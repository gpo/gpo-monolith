import { isLiveReceiptStatus } from '@gpo/tax-receipts-core';
import type { ArtifactStoreDeps } from '../artifacts/store.js';
import { storeArtifact } from '../artifacts/store.js';
import { withChangeLog } from '../changelog/write.js';
import { resolveRecipientName } from '../receipts/recipient.js';
import type { ReceiptReprint, ReceiptReprintKind, ReceiptStatus } from '../generated/prisma/index.js';
import { ReceiptNotFoundError, TerminalReceiptError } from '../receipts/errors.js';
import { receiptPrintedFields } from '../receipts/combined.js';
import { renderReceiptPdf } from '../receipts/pdf.js';
import { getReceiptSettings } from '../receipts/settings.js';

/**
 * Correction action 3 and the lost status (corrections.md, ticket 3.11): a new
 * PDF for an issued receipt WITHOUT cancelling it.
 *
 *  - LOST_COPY: the donor lost the receipt. It is reprinted unaltered and
 *    marked as a copy on all three portions, and the original's status moves
 *    from ISSUED to LOST (EO status L, evaluation row 59; the ALL report then
 *    files it as L, open-questions O41). LOST is still a valid receipt: it
 *    counts everywhere ISSUED does (`isLiveReceiptStatus`), and it can be
 *    reprinted again.
 *  - CORRECTED: the donor's name was misspelled and nothing else is wrong. The
 *    receipt is regenerated with the corrected spelling. Only a non-material
 *    fix qualifies: anything that changes who the donor is, or the amount,
 *    entity, period, or date, is a reissue (actions 2 and 4 to 12), so a name
 *    that differs by more than a few characters is refused.
 *
 * The receipt row stays exactly as it was (invariant 7 freezes its PDF and its
 * name snapshot), so the reproduction lives in `ReceiptReprint`. The ALL and
 * S2P2 reports read the donor's name from the contact, not the snapshot, so the
 * corrected spelling reaches EO by fixing the contact, not by anything here.
 */

export class ReprintNotAllowedError extends Error {
  readonly statusCode = 422;
  constructor(message: string) {
    super(message);
    this.name = 'ReprintNotAllowedError';
  }
}

/** The change is not a spelling fix; it is material, so it is a reissue. */
export class MaterialChangeError extends Error {
  readonly statusCode = 409;
  constructor(message: string) {
    super(message);
    this.name = 'MaterialChangeError';
  }
}

export interface ReprintInput {
  receiptId: string;
  actorUserId: string;
  /** mandatory (invariant 5). */
  reason: string;
  kind: ReceiptReprintKind;
  /** required for CORRECTED, refused for LOST_COPY */
  correctedName?: string;
}

export interface ReprintResult {
  reprintId: string;
  receiptId: string;
  artifactId: string;
  kind: ReceiptReprintKind;
  /** the receipt's status after the reprint: LOST after a lost copy */
  status: ReceiptStatus;
}

function normalizeName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return prev[b.length]!;
}

/** True when `corrected` is the same person's name with a spelling fix: a
 *  handful of characters apart, after ignoring case, accents, and punctuation.
 *  Deliberately conservative; a refusal only sends the operator to a reissue. */
export function isSpellingFix(original: string, corrected: string): boolean {
  const a = normalizeName(original);
  const b = normalizeName(corrected);
  if (a.length === 0 || b.length === 0) return false;
  const distance = editDistance(a, b);
  return distance <= 3 && distance / Math.max(a.length, b.length) <= 0.25;
}

export async function reprintReceipt(deps: ArtifactStoreDeps, input: ReprintInput): Promise<ReprintResult> {
  const { prisma } = deps;

  const receipt = await prisma.receipt.findUnique({
    where: { id: input.receiptId },
    include: {
      addressSnapshot: true,
      contact: { select: { contributorId: true } },
      allocations: { include: { contribution: true }, orderBy: { id: 'asc' } },
    },
  });
  if (!receipt) throw new ReceiptNotFoundError(input.receiptId);
  if (!isLiveReceiptStatus(receipt.status)) throw new TerminalReceiptError(receipt.id, receipt.status);
  if (receipt.numberSource !== 'SEQUENCE') {
    throw new ReprintNotAllowedError(
      `receipt ${receipt.receiptNumber} was issued outside Cedar (a foreign, EO-stock, or CiviCRM number); there is no PDF to reproduce`,
    );
  }
  if (receipt.allocations.length === 0) {
    throw new ReprintNotAllowedError(`receipt ${receipt.receiptNumber} has no allocations`);
  }

  let contributorName = receipt.contactNameSnapshot;
  if (input.kind === 'CORRECTED') {
    const corrected = input.correctedName?.trim();
    if (!corrected) throw new ReprintNotAllowedError('a corrected reprint needs the corrected name');
    if (corrected === receipt.contactNameSnapshot) {
      throw new ReprintNotAllowedError('the corrected name is the same as the name already on the receipt');
    }
    if (!isSpellingFix(receipt.contactNameSnapshot, corrected)) {
      throw new MaterialChangeError(
        `"${corrected}" is not a spelling fix of "${receipt.contactNameSnapshot}"; a change of who the donor is ` +
          'is material, so reissue the receipt (or move the contribution) instead',
      );
    }
    contributorName = corrected;
  } else if (input.correctedName !== undefined) {
    throw new ReprintNotAllowedError('a lost-receipt copy is reprinted unaltered; it takes no corrected name');
  }

  // A combined receipt reprints its date range and shared fields
  // (`receipts/combined.ts`), exactly as it was issued.
  const printed = receiptPrintedFields(receipt.allocations.map((a) => a.contribution));
  const primary = printed.primary;
  const snapshot = receipt.addressSnapshot;
  const bytes = await renderReceiptPdf({
    receiptNumber: receipt.receiptNumber,
    issueDate: receipt.issueDate,
    acceptedAt: printed.acceptedFrom,
    acceptedThrough: printed.acceptedThrough,
    eligibleAmountCents: receipt.allocations.reduce((sum, a) => sum + a.amountCents, 0),
    isGoodsServices: printed.goodsServices,
    // the recipient the receipt recorded; a receipt issued before recipients
    // were recorded resolves it from its contribution (#185)
    recipientName: receipt.recipientName ?? (await resolveRecipientName(prisma, primary)),
    eoContributorId: receipt.contact.contributorId,
    contributorName,
    addressLine1: snapshot.line1,
    addressLine2: snapshot.line2,
    city: snapshot.city,
    province: snapshot.province,
    postalCode: snapshot.postalCode,
    country: snapshot.country,
    isCopy: input.kind === 'LOST_COPY',
    layout: (await getReceiptSettings(prisma)).receiptLayout,
  });
  const artifact = await storeArtifact(deps, { kind: 'PDF', bytes, extension: 'pdf' });

  const reprint: ReceiptReprint = await withChangeLog(
    prisma,
    { userId: input.actorUserId, reason: input.reason },
    async (ctx) => {
      const created = await ctx.tx.receiptReprint.create({
        data: {
          receiptId: receipt.id,
          kind: input.kind,
          correctedName: input.kind === 'CORRECTED' ? contributorName : null,
          artifactId: artifact.id,
          reason: input.reason,
          createdByUserId: input.actorUserId,
        },
      });
      if (input.kind === 'LOST_COPY' && receipt.status === 'ISSUED') {
        await ctx.tx.receipt.update({ where: { id: receipt.id }, data: { status: 'LOST' } });
        await ctx.log({ subjectType: 'Receipt', subjectId: receipt.id, before: { status: 'ISSUED' }, after: { status: 'LOST' } });
      }
      await ctx.log({
        subjectType: 'Receipt',
        subjectId: receipt.id,
        after: { reprintId: created.id, kind: created.kind, artifactId: artifact.id, correctedName: created.correctedName },
      });
      return created;
    },
  );

  return {
    reprintId: reprint.id,
    receiptId: receipt.id,
    artifactId: artifact.id,
    kind: reprint.kind,
    status: input.kind === 'LOST_COPY' ? 'LOST' : receipt.status,
  };
}
