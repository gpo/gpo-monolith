import { PARTY_LEGAL_NAME, resolveRecipientNames, MissingRecipientNameError, recipientKey } from '../receipts/recipient.js';
import { withChangeLog, type ChangeLogContext } from '../changelog/write.js';
import type { PrismaClient } from '../generated/prisma/index.js';
import {
  receiptNumberDigits,
  receiptsInReplacementOrder,
  type LegacyAddress,
  type LegacyContribution,
  type LegacyExtract,
  type LegacyProblem,
  type LegacyReceipt,
} from './civicrm-extract.js';

/**
 * Writes a checked CiviCRM extract into Cedar (#191).
 *
 * `planCivicrmImport` compares the extract with what Cedar already holds and
 * returns what a run would write, plus any errors that stop it. It writes
 * nothing, so it is also the dry run. `applyCivicrmImport` writes the plan.
 *
 * What the import keeps from CiviCRM:
 *
 * - each contributor under its CiviCRM contact id, as Cedar's contributor
 *   id (Cedar's own ids start at 10,000,000, #170);
 * - each contribution as a LEGACY_IMPORT payment carrying one contribution,
 *   with the payment's external reference `civicrm:contribution:<id>`;
 * - each receipt under its CiviCRM number, with source LEGACY, its status
 *   (issued, cancelled, void, or lost), the name and address it was issued
 *   to, its recipient, which receipt replaced it, and its allocations. A
 *   legacy receipt has no PDF in Cedar.
 *
 * Every row is written inside a change-logged transaction (invariant 5), in
 * batches, with the run's reason; the database's invariants hold throughout.
 * A run is safe to repeat: a contributor, contribution, or receipt already
 * imported is left alone, so a run stopped partway can be run again.
 *
 * Finally the GPO- receipt sequence is raised to at least the highest
 * number CiviCRM issued, so Cedar's next receipt follows it and no number is
 * ever reused.
 */

export const CIVICRM_PAYMENT_REF_PREFIX = 'civicrm:contribution:';
export const LEGACY_ADDRESS_SOURCE = 'civicrm-import';
const SEQUENCE_PREFIX = 'GPO-';
const BATCH = 200;
const BATCH_TIMEOUT_MS = 120_000;

export function civicrmPaymentRef(contributionId: string): string {
  return `${CIVICRM_PAYMENT_REF_PREFIX}${contributionId}`;
}

export interface CivicrmImportPlan {
  extract: LegacyExtract;
  errors: LegacyProblem[];
  warnings: LegacyProblem[];
  /** periods from periods.csv that Cedar does not have yet */
  newPeriodIds: Set<number>;
  /** contributor id -> Cedar contact id, for contributors already in Cedar */
  existingContacts: Map<string, string>;
  /** CiviCRM contribution id -> Cedar contribution id, already imported */
  existingContributions: Map<string, string>;
  /** receipt number -> Cedar receipt id, already imported */
  existingReceipts: Map<string, { id: string; replacedById: string | null }>;
  /** leadership contestant name -> id */
  contestants: Map<string, string>;
  /** receipt number -> recipient name, for receipts that left it blank */
  recipients: Map<string, string>;
  counts: { contributors: number; contributions: number; receipts: number; periods: number };
}

function chunks<T>(items: readonly T[], size = BATCH): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Compare an extract with Cedar. Writes nothing. */
export async function planCivicrmImport(
  prisma: PrismaClient,
  read: { extract: LegacyExtract; errors: LegacyProblem[]; warnings: LegacyProblem[] },
): Promise<CivicrmImportPlan> {
  const { extract } = read;
  const errors = [...read.errors];
  const warnings = [...read.warnings];

  // --- periods
  const cedarPeriods = new Map((await prisma.period.findMany()).map((p) => [p.id, p]));
  const newPeriodIds = new Set<number>();
  for (const p of extract.periods) {
    const have = cedarPeriods.get(p.id);
    if (!have) newPeriodIds.add(p.id);
    else if (have.startsAt.getTime() !== p.startsAt.getTime() || have.endsAt.getTime() !== p.endsAt.getTime()) {
      warnings.push({
        file: 'periods.csv',
        line: p.line,
        message: `period ${p.id} is already in Cedar with different dates; Cedar's are kept`,
      });
    }
  }
  const knownPeriod = (id: number) => cedarPeriods.has(id) || newPeriodIds.has(id);
  const missingPeriods = new Map<number, number>();
  for (const c of extract.contributions) {
    if (!knownPeriod(c.periodId)) missingPeriods.set(c.periodId, (missingPeriods.get(c.periodId) ?? 0) + 1);
  }
  for (const [id, n] of missingPeriods) {
    errors.push({
      file: 'contributions.csv',
      line: 0,
      message: `period ${id} (${n} contribution${n === 1 ? '' : 's'}) is not in Cedar; add it to periods.csv or under Admin`,
    });
  }

  // --- leadership contestants
  const contestants = new Map<string, string>();
  const allContestants = await prisma.leadershipContestant.findMany({ select: { id: true, name: true } });
  for (const c of allContestants) contestants.set(c.name.trim().toLowerCase(), c.id);
  const missingContestants = new Set<string>();
  for (const c of extract.contributions) {
    if (c.leadershipContestant && !contestants.has(c.leadershipContestant.toLowerCase())) {
      missingContestants.add(c.leadershipContestant);
    }
  }
  for (const name of missingContestants) {
    errors.push({
      file: 'contributions.csv',
      line: 0,
      message: `leadership contestant "${name}" is not in Cedar; add them under Admin > Leadership contestants`,
    });
  }

  // --- what earlier runs (or Cedar itself) already hold
  const existingContacts = new Map<string, string>();
  for (const ids of chunks(extract.contributors.map((c) => c.contributorId), 5000)) {
    const rows = await prisma.contact.findMany({
      where: { contributorId: { in: ids } },
      select: { id: true, contributorId: true, name: true },
    });
    for (const r of rows) existingContacts.set(r.contributorId, r.id);
  }
  const existingContributions = new Map<string, string>();
  for (const ids of chunks(extract.contributions.map((c) => civicrmPaymentRef(c.contributionId)), 5000)) {
    const rows = await prisma.payment.findMany({
      where: { source: 'LEGACY_IMPORT', externalRef: { in: ids } },
      select: { externalRef: true, contributions: { select: { id: true } } },
    });
    for (const r of rows) {
      const cid = r.externalRef!.slice(CIVICRM_PAYMENT_REF_PREFIX.length);
      if (r.contributions[0]) existingContributions.set(cid, r.contributions[0].id);
    }
  }
  const existingReceipts = new Map<string, { id: string; replacedById: string | null }>();
  for (const numbers of chunks(extract.receipts.map((r) => r.receiptNumber), 5000)) {
    const rows = await prisma.receipt.findMany({
      where: { receiptNumber: { in: numbers } },
      select: { id: true, receiptNumber: true, numberSource: true, replacedById: true },
    });
    for (const r of rows) {
      if (r.numberSource !== 'LEGACY') {
        const line = extract.receipts.find((x) => x.receiptNumber === r.receiptNumber)?.line ?? 0;
        errors.push({
          file: 'receipts.csv',
          line,
          message: `receipt ${r.receiptNumber} is already a receipt Cedar issued or recorded, not a CiviCRM one`,
        });
      } else {
        existingReceipts.set(r.receiptNumber, { id: r.id, replacedById: r.replacedById });
      }
    }
  }

  // --- recipients for receipts that leave it blank
  const contributionsById = new Map(extract.contributions.map((c) => [c.contributionId, c]));
  const subjectOf = (c: LegacyContribution) => ({
    entityKind: c.entityKind,
    ridingNumber: c.ridingNumber,
    periodId: c.periodId,
    leadershipContestantId: c.leadershipContestant ? (contestants.get(c.leadershipContestant.toLowerCase()) ?? null) : null,
  });
  const recipients = new Map<string, string>();
  const needRecipient = extract.receipts.filter((r) => !r.recipientName && !existingReceipts.has(r.receiptNumber));
  const subjects = needRecipient
    .map((r) => contributionsById.get(r.allocations[0]?.contributionId ?? ''))
    .filter((c): c is LegacyContribution => c !== undefined)
    .map(subjectOf);
  let names = new Map<string, string>();
  try {
    names = await resolveRecipientNames(prisma, subjects);
  } catch (err) {
    if (!(err instanceof MissingRecipientNameError)) throw err;
    errors.push({
      file: 'receipts.csv',
      line: 0,
      message: `${err.message} Or fill in the recipient column for those receipts.`,
    });
  }
  for (const r of needRecipient) {
    const c = contributionsById.get(r.allocations[0]?.contributionId ?? '');
    if (!c) continue;
    const name = c.entityKind === 'PARTY' ? PARTY_LEGAL_NAME : names.get(recipientKey(subjectOf(c)));
    if (name) recipients.set(r.receiptNumber, name);
  }

  const counts = {
    periods: newPeriodIds.size,
    contributors: extract.contributors.filter((c) => !existingContacts.has(c.contributorId)).length,
    contributions: extract.contributions.filter((c) => !existingContributions.has(c.contributionId)).length,
    receipts: extract.receipts.filter((r) => !existingReceipts.has(r.receiptNumber)).length,
  };
  return {
    extract,
    errors,
    warnings,
    newPeriodIds,
    existingContacts,
    existingContributions,
    existingReceipts,
    contestants,
    recipients,
    counts,
  };
}

export class CivicrmImportBlockedError extends Error {
  constructor(readonly errors: LegacyProblem[]) {
    super(`the extract has ${errors.length} error${errors.length === 1 ? '' : 's'}; nothing was imported`);
    this.name = 'CivicrmImportBlockedError';
  }
}

export interface ApplyCivicrmImportOptions {
  /** the person running the import, recorded as the actor; null = system */
  actorUserId: string | null;
  /** the change-log reason for every row, e.g. "CiviCRM history import, extract of 2026-12-15" */
  reason: string;
  onProgress?: (message: string) => void;
}

export interface CivicrmImportResult {
  written: { periods: number; contributors: number; contributions: number; receipts: number; replacements: number };
  sequence: { before: number | null; after: number | null };
}

function addressJson(a: LegacyAddress | null) {
  if (!a) return [];
  return [
    {
      housenumber: null,
      street: a.street || null,
      city: a.city || null,
      state: a.province || null,
      postalcode: a.postalCode || null,
      country: a.country || null,
    },
  ];
}

async function inBatches<T>(
  prisma: PrismaClient,
  items: readonly T[],
  opts: ApplyCivicrmImportOptions,
  label: string,
  write: (ctx: ChangeLogContext, item: T) => Promise<void>,
): Promise<void> {
  let done = 0;
  for (const batch of chunks(items)) {
    await withChangeLog(
      prisma,
      { userId: opts.actorUserId, reason: opts.reason },
      async (ctx) => {
        for (const item of batch) await write(ctx, item);
      },
      { timeoutMs: BATCH_TIMEOUT_MS },
    );
    done += batch.length;
    opts.onProgress?.(`${label}: ${done} of ${items.length}`);
  }
}

/** Write a plan. Refuses a plan with errors, and writes nothing then. */
export async function applyCivicrmImport(
  prisma: PrismaClient,
  plan: CivicrmImportPlan,
  opts: ApplyCivicrmImportOptions,
): Promise<CivicrmImportResult> {
  if (plan.errors.length > 0) throw new CivicrmImportBlockedError(plan.errors);
  const { extract } = plan;
  const written = { periods: 0, contributors: 0, contributions: 0, receipts: 0, replacements: 0 };

  // --- periods
  const periods = extract.periods.filter((p) => plan.newPeriodIds.has(p.id));
  await inBatches(prisma, periods, opts, 'periods', async (ctx, p) => {
    const row = await ctx.tx.period.create({
      data: { id: p.id, name: p.name, kind: p.kind, startsAt: p.startsAt, endsAt: p.endsAt, ridingNumbers: p.ridingNumbers },
    });
    await ctx.log({ subjectType: 'Period', subjectId: String(row.id), after: row });
    written.periods += 1;
  });

  // --- contributors
  const contactIds = new Map(plan.existingContacts);
  const newContributors = extract.contributors.filter((c) => !contactIds.has(c.contributorId));
  await inBatches(prisma, newContributors, opts, 'contributors', async (ctx, c) => {
    const row = await ctx.tx.contact.create({
      data: {
        contributorId: c.contributorId,
        name: c.name,
        firstName: c.firstName,
        lastName: c.lastName,
        email: c.email,
        addresses: addressJson(c.address),
      },
    });
    await ctx.log({ subjectType: 'Contact', subjectId: row.id, after: row });
    contactIds.set(c.contributorId, row.id);
    written.contributors += 1;
  });

  // --- contributions, each on its own payment
  const contributionIds = new Map(plan.existingContributions);
  const contributions = extract.contributions.filter((c) => !contributionIds.has(c.contributionId));
  await inBatches(prisma, contributions, opts, 'contributions', async (ctx, c) => {
    const contactId = contactIds.get(c.contributorId)!;
    const payment = await ctx.tx.payment.create({
      data: {
        source: 'LEGACY_IMPORT',
        contactId,
        amountCents: c.amountCents,
        receivedAt: c.acceptedAt,
        method: c.method,
        externalRef: civicrmPaymentRef(c.contributionId),
        state: c.status === 'REFUNDED' ? 'REFUNDED' : 'RECEIVED',
        createdByUserId: opts.actorUserId,
      },
    });
    await ctx.log({ subjectType: 'Payment', subjectId: payment.id, after: payment });
    const row = await ctx.tx.contribution.create({
      data: {
        paymentId: payment.id,
        contactId,
        amountCents: c.amountCents,
        acceptedAt: c.acceptedAt,
        status: c.status,
        note: c.note,
        periodId: c.periodId,
        ridingNumber: c.ridingNumber,
        entityKind: c.entityKind,
        leadershipContestantId: c.leadershipContestant
          ? (plan.contestants.get(c.leadershipContestant.toLowerCase()) ?? null)
          : null,
        receivedBy: c.receivedBy,
        goodsServices: c.goodsServices,
        nonDeductibleCents: c.nonDeductibleCents,
        sourceCode: c.sourceCode,
        createdByUserId: opts.actorUserId,
      },
    });
    await ctx.log({ subjectType: 'Contribution', subjectId: row.id, after: row });
    contributionIds.set(c.contributionId, row.id);
    written.contributions += 1;
  });

  // --- receipts, each after the receipt it replaced
  const contributorsById = new Map(extract.contributors.map((c) => [c.contributorId, c]));
  const contributionsById = new Map(extract.contributions.map((c) => [c.contributionId, c]));
  const receiptIds = new Map<string, string>();
  for (const [n, r] of plan.existingReceipts) receiptIds.set(n, r.id);
  const replacedFrom = new Map<string, string>();
  for (const r of extract.receipts) if (r.replacedBy) replacedFrom.set(r.replacedBy, r.receiptNumber);

  const receipts = receiptsInReplacementOrder(extract.receipts).filter((r) => !plan.existingReceipts.has(r.receiptNumber));
  await inBatches(prisma, receipts, opts, 'receipts', async (ctx, r: LegacyReceipt) => {
    const contributor = contributorsById.get(r.contributorId)!;
    const contactId = contactIds.get(r.contributorId)!;
    const first = contributionsById.get(r.allocations[0]!.contributionId)!;
    const a = r.address ?? contributor.address;
    const snapshot = await ctx.tx.addressSnapshot.create({
      data: {
        contactId,
        periodId: first.periodId,
        line1: a?.street || 'unknown',
        city: a?.city ?? '',
        province: a?.province ?? 'ON',
        postalCode: a?.postalCode ?? '',
        country: a?.country ?? 'CA',
        source: LEGACY_ADDRESS_SOURCE,
        capturedAt: r.issueDate,
      },
    });
    await ctx.log({ subjectType: 'AddressSnapshot', subjectId: snapshot.id, after: snapshot });
    const original = replacedFrom.get(r.receiptNumber);
    const receipt = await ctx.tx.receipt.create({
      data: {
        receiptNumber: r.receiptNumber,
        numberSource: 'LEGACY',
        status: r.status,
        reissuedFromId: original ? (receiptIds.get(original) ?? null) : null,
        entityKind: first.entityKind,
        ridingNumber: first.ridingNumber,
        periodId: first.periodId,
        issueDate: r.issueDate,
        contactId,
        contactNameSnapshot: r.nameOnReceipt ?? contributor.name,
        recipientName: r.recipientName ?? plan.recipients.get(r.receiptNumber)!,
        addressSnapshotId: snapshot.id,
        delivery: 'MAIL',
      },
    });
    const allocations = [];
    for (const al of r.allocations) {
      const c = contributionsById.get(al.contributionId)!;
      const allocation = await ctx.tx.receiptAllocation.create({
        data: {
          receiptId: receipt.id,
          contributionId: contributionIds.get(al.contributionId)!,
          amountCents: al.amountCents ?? c.amountCents - c.nonDeductibleCents,
        },
      });
      allocations.push(allocation);
    }
    await ctx.log({ subjectType: 'Receipt', subjectId: receipt.id, after: receipt });
    for (const allocation of allocations) {
      await ctx.log({ subjectType: 'ReceiptAllocation', subjectId: allocation.id, after: allocation });
    }
    receiptIds.set(r.receiptNumber, receipt.id);
    written.receipts += 1;
  });

  // --- which receipt replaced each cancelled one
  const links = extract.receipts.filter(
    (r) => r.replacedBy !== null && (plan.existingReceipts.get(r.receiptNumber)?.replacedById ?? null) === null,
  );
  await inBatches(prisma, links, opts, 'replacements', async (ctx, r) => {
    const id = receiptIds.get(r.receiptNumber)!;
    const replacedById = receiptIds.get(r.replacedBy!)!;
    await ctx.tx.receipt.update({ where: { id }, data: { replacedById } });
    await ctx.log({ subjectType: 'Receipt', subjectId: id, before: { replacedById: null }, after: { replacedById } });
    written.replacements += 1;
  });

  const sequence = await raiseSequencePastLegacy(prisma);
  opts.onProgress?.(`receipt sequence: ${sequence.before ?? 'none'} -> ${sequence.after ?? 'none'}`);
  return { written, sequence };
}

/**
 * Raise the GPO- sequence to at least the highest number on any CiviCRM
 * receipt in Cedar, so the next receipt Cedar issues follows the last one
 * CiviCRM issued. The counter never goes down (invariant 3's trigger).
 */
export async function raiseSequencePastLegacy(
  prisma: PrismaClient,
): Promise<{ before: number | null; after: number | null }> {
  const legacy = await prisma.receipt.findMany({ where: { numberSource: 'LEGACY' }, select: { receiptNumber: true } });
  const highest = legacy.reduce((max, r) => Math.max(max, receiptNumberDigits(r.receiptNumber) ?? 0), 0);
  return prisma.$transaction(async (tx) => {
    const seq = await tx.receiptSequence.findUnique({ where: { prefix: SEQUENCE_PREFIX } });
    if (!seq) {
      if (highest === 0) return { before: null, after: null };
      await tx.receiptSequence.create({ data: { prefix: SEQUENCE_PREFIX, counter: highest } });
      return { before: null, after: highest };
    }
    if (seq.counter >= highest) return { before: seq.counter, after: seq.counter };
    await tx.receiptSequence.update({ where: { prefix: SEQUENCE_PREFIX }, data: { counter: highest } });
    return { before: seq.counter, after: highest };
  });
}
