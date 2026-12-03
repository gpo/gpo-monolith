import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reprintReceipt, ReprintNotAllowedError } from '../corrections/reprint.js';
import { issueReceipt } from '../receipts/issue.js';
import { createTestContribution, fixtureContact, fixtureWrite, resetDb, seedBaseline, testAssociationName, testPrisma } from '../test/db.js';
import { sampleExtract } from '../test/civicrm-extract.js';
import { readCivicrmExtract } from './civicrm-extract.js';
import { applyCivicrmImport, CivicrmImportBlockedError, civicrmPaymentRef, planCivicrmImport } from './civicrm-import.js';
import {
  compareWithFiledAll,
  formatReconciliationReport,
  summarizeCedarLegacy,
  summarizeExtract,
} from './civicrm-reconcile.js';

const prisma = testPrisma();
const REASON = 'CiviCRM history import (#191), test extract';

let storageDir: string;

/** A receipt Cedar issues itself, from its own sequence. */
async function issueCedarReceipt(actorUserId: string) {
  const contact = await fixtureContact(prisma, {
    data: {
      name: 'New Donor',
      addresses: [{ street: '1 Main St', city: 'Toronto', state: 'ON', postalcode: 'M1M 1M1', country: 'CA' }],
    },
  });
  const contribution = await createTestContribution(prisma, {
    contactId: contact.id,
    amountCents: 5_000,
    acceptedAt: new Date('2026-03-01T12:00:00Z'),
  });
  await fixtureWrite(prisma, (tx) => tx.contribution.update({ where: { id: contribution.id }, data: { periodId: 67 } }));
  return issueReceipt({ prisma, storageDir }, { contributionId: contribution.id, actorUserId, reason: 'test' });
}

async function plan(files = sampleExtract()) {
  return planCivicrmImport(prisma, readCivicrmExtract(files));
}

describe('CiviCRM history import (#191)', () => {
  let baseline: Awaited<ReturnType<typeof seedBaseline>>;

  beforeEach(async () => {
    await resetDb(prisma);
    baseline = await seedBaseline(prisma);
    storageDir = await mkdtemp(path.join(tmpdir(), 'gpo-civicrm-import-'));
  });

  afterEach(async () => {
    await rm(storageDir, { recursive: true, force: true });
  });

  it('brings in contributors, contributions, and receipts with their CiviCRM ids and numbers', async () => {
    const p = await plan();
    expect(p.errors).toEqual([]);
    expect(p.counts).toEqual({ periods: 1, contributors: 3, contributions: 5, receipts: 5 });

    const result = await applyCivicrmImport(prisma, p, { actorUserId: baseline.cfoUserId, reason: REASON });
    expect(result.written).toEqual({ periods: 1, contributors: 3, contributions: 5, receipts: 5, replacements: 1 });

    const pat = await prisma.contact.findUniqueOrThrow({ where: { contributorId: '1234' } });
    expect(pat).toMatchObject({ name: 'Pat Legacy', firstName: 'Pat', lastName: 'Legacy', email: 'pat@example.org' });
    expect(pat.addresses).toEqual([
      { housenumber: null, street: '12 Elm St', city: 'Guelph', state: 'ON', postalcode: 'N1H 1A1', country: 'CA' },
    ]);

    const payment = await prisma.payment.findFirstOrThrow({
      where: { externalRef: civicrmPaymentRef('9003') },
      include: { contributions: true },
    });
    expect(payment).toMatchObject({ source: 'LEGACY_IMPORT', amountCents: 100_000, state: 'RECEIVED' });
    expect(payment.contributions[0]).toMatchObject({
      periodId: 50,
      entityKind: 'PARTY',
      acceptedAt: new Date('2019-09-09T18:30:00.000Z'),
    });

    const receipts = await prisma.receipt.findMany({
      include: { allocations: true, addressSnapshot: true },
      orderBy: { receiptNumber: 'asc' },
    });
    expect(receipts.map((r) => [r.receiptNumber, r.numberSource, r.status])).toEqual([
      ['402100', 'LEGACY', 'ISSUED'],
      ['402101', 'LEGACY', 'CANCELLED'],
      ['402102', 'LEGACY', 'ISSUED'],
      ['402104', 'LEGACY', 'ISSUED'],
      ['402600', 'LEGACY', 'LOST'],
    ]);
    const byNumber = new Map(receipts.map((r) => [r.receiptNumber, r]));
    const cancelled = byNumber.get('402101')!;
    const replacement = byNumber.get('402102')!;
    expect(cancelled.replacedById).toBe(replacement.id);
    expect(replacement.reissuedFromId).toBe(cancelled.id);
    expect(cancelled.contactNameSnapshot).toBe('Pat Legacey');
    // recipient: given in the extract, or worked out from the contribution
    expect(byNumber.get('402100')!.recipientName).toBe('Green Party of Ontario');
    expect(replacement.recipientName).toBe(testAssociationName(47));
    expect(replacement).toMatchObject({ entityKind: 'CA', ridingNumber: 47, periodId: 50, pdfArtifactId: null });
    // partial allocation, and the eligible amount by default
    expect(byNumber.get('402600')!.allocations.map((a) => a.amountCents)).toEqual([50_000]);
    expect(byNumber.get('402104')!.allocations.map((a) => a.amountCents)).toEqual([4_000]);
    expect(byNumber.get('402104')!.addressSnapshot).toMatchObject({ line1: 'unknown', source: 'civicrm-import' });

    // every row has its change-log entry, with the run's reason and actor
    const entries = await prisma.changeLogEntry.findMany({ where: { reason: REASON } });
    const bySubject = (t: string) => entries.filter((e) => e.subjectType === t).length;
    expect(bySubject('Contact')).toBe(3);
    expect(bySubject('Payment')).toBe(5);
    expect(bySubject('Contribution')).toBe(5);
    expect(bySubject('Receipt')).toBe(6); // five created, one linked to its replacement
    expect(bySubject('ReceiptAllocation')).toBe(5);
    expect(bySubject('Period')).toBe(1);
    expect(entries.every((e) => e.actorUserId === baseline.cfoUserId)).toBe(true);
  });

  it("moves Cedar's sequence past the last CiviCRM number, so no number is reused", async () => {
    const result = await applyCivicrmImport(prisma, await plan(), { actorUserId: null, reason: REASON });
    expect(result.sequence).toEqual({ before: 402_509, after: 402_600 });

    const issued = await issueCedarReceipt(baseline.cfoUserId);
    expect(issued.receiptNumber).toBe('GPO-00402601');
  });

  it('never lowers the sequence', async () => {
    await prisma.receiptSequence.update({ where: { prefix: 'GPO-' }, data: { counter: 500_000 } });
    const result = await applyCivicrmImport(prisma, await plan(), { actorUserId: null, reason: REASON });
    expect(result.sequence).toEqual({ before: 500_000, after: 500_000 });
  });

  it('can be run again: what is already imported is left alone', async () => {
    await applyCivicrmImport(prisma, await plan(), { actorUserId: null, reason: REASON });
    const again = await plan();
    expect(again.errors).toEqual([]);
    expect(again.counts).toEqual({ periods: 0, contributors: 0, contributions: 0, receipts: 0 });
    const result = await applyCivicrmImport(prisma, again, { actorUserId: null, reason: REASON });
    expect(result.written).toEqual({ periods: 0, contributors: 0, contributions: 0, receipts: 0, replacements: 0 });
    expect(await prisma.receipt.count()).toBe(5);
    expect(await prisma.contribution.count()).toBe(5);
  });

  it('picks up where a stopped run left off', async () => {
    // a first run that only had the contributors and contributions
    const partial = sampleExtract();
    partial.receipts = partial.receipts.split('\n')[0] + '\n';
    await applyCivicrmImport(prisma, await plan(partial), { actorUserId: null, reason: REASON });
    const rest = await plan();
    expect(rest.counts).toEqual({ periods: 0, contributors: 0, contributions: 0, receipts: 5 });
    await applyCivicrmImport(prisma, rest, { actorUserId: null, reason: REASON });
    expect(await prisma.receipt.count({ where: { numberSource: 'LEGACY' } })).toBe(5);
  });

  it('refuses, writing nothing, while the extract has errors', async () => {
    const files = sampleExtract();
    files.periods = 'period_id,name,kind,starts_on,ends_on\n';
    files.contributions += '9010,1234,40,2019-04-01,50,LC,,,,,,\n';
    const p = await plan(files);
    const messages = p.errors.map((e) => e.message);
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.stringContaining('period 50 (5 contributions) is not in Cedar'),
        expect.stringContaining('contribution 9010: a leadership contribution needs its leadership_contestant'),
      ]),
    );
    await expect(applyCivicrmImport(prisma, p, { actorUserId: null, reason: REASON })).rejects.toThrow(
      CivicrmImportBlockedError,
    );
    expect(await prisma.contact.count()).toBe(0);
  });

  it('refuses a receipt number Cedar already issued', async () => {
    const issued = await issueCedarReceipt(baseline.cfoUserId);
    const files = sampleExtract();
    files.receipts = files.receipts.replace('402100,', `${issued.receiptNumber},`);
    const p = await plan(files);
    expect(p.errors.map((e) => e.message)).toContain(
      `receipt ${issued.receiptNumber} is already a receipt Cedar issued or recorded, not a CiviCRM one`,
    );
  });

  it('does not reprint a CiviCRM receipt, which has no PDF in Cedar', async () => {
    await applyCivicrmImport(prisma, await plan(), { actorUserId: null, reason: REASON });
    const r = await prisma.receipt.findUniqueOrThrow({ where: { receiptNumber: '402100' } });
    await expect(
      reprintReceipt(
        { prisma, storageDir },
        { receiptId: r.id, kind: 'LOST_COPY', reason: 'donor lost it', actorUserId: baseline.cfoUserId },
      ),
    ).rejects.toThrow(ReprintNotAllowedError);
  });

  it('reconciles: Cedar holds the same counts and totals as the extract, and matches the filed ALL', async () => {
    const p = await plan();
    const result = await applyCivicrmImport(prisma, p, { actorUserId: null, reason: REASON });
    const cedar = await summarizeCedarLegacy(prisma);
    expect(cedar).toEqual(summarizeExtract(p.extract));
    const party = cedar.find((r) => r.entity === 'P')!;
    expect(party).toMatchObject({ periodId: 50, contributions: 4, contributionCents: 117_500 });
    expect(party.receipts).toEqual({ I: { count: 2, cents: 14_000 }, C: { count: 0, cents: 0 }, L: { count: 1, cents: 50_000 } });

    const filed = [
      'Party_ID,Contributor_ID,Receipt_Number,Receipt_Status,Contribution_Amount,Contribution_Period_ID',
      '8,1234,402100,I,100.00,50',
      '8,1234,402101,C,300.00,50',
      '8,5678,402600,I,500.00,50',
      '8,91,402104,I,40.00,49',
      '8,1,402999,I,10.00,50',
    ].join('\n');
    const comparison = await compareWithFiledAll(prisma, '2019_ALL.csv', filed);
    expect(comparison).toEqual({
      file: '2019_ALL.csv',
      rows: 5,
      matched: 2,
      missing: ['402999'],
      differences: [
        { receiptNumber: '402600', field: 'status', filed: 'I', cedar: 'L' },
        { receiptNumber: '402104', field: 'period', filed: '49', cedar: '50' },
      ],
    });

    const report = formatReconciliationReport({ plan: p, result, cedar, filed: [comparison], generatedAt: new Date(0) });
    expect(report).toContain('The import ran.');
    expect(report).toContain('moved from 402509 to 402600');
    expect(report).toContain('## Flagged for review (3)');
    expect(report).toContain('| 50 | P |  | 4 | $1175.00 | 0 | 2 | 0 | 1 | $640.00 | yes |');
    expect(report).toContain('2 match Cedar; 1 are not in Cedar; 2 differences.');
  });
});
