import { etIsoDate } from '@gpo/tax-receipts-core';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFParse } from 'pdf-parse';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withChangeLog } from '../changelog/write.js';
import type { Prisma } from '../generated/prisma/index.js';
import { issueReceipt } from '../receipts/issue.js';
import { setPartyCfoSignatory } from '../receipts/settings.js';
import { createTestContribution, fixtureContact, resetDb, seedBaseline, testAssociationName, testPrisma } from '../test/db.js';
import { cancelReceipt, reissueReceipt } from './cancel.js';
import { findCancelledCopy } from './cancellation-notice.js';
import {
  CANCELLATION_REASON_LABELS,
  findLatestCancellationNotice,
  generateCancellationNotice,
} from './notice-of-cancellation.js';

const prisma = testPrisma();

async function pdfText(bytes: Buffer): Promise<string> {
  const parser = new PDFParse({ data: new Uint8Array(bytes) });
  try {
    return (await parser.getText()).text.replace(/[ \t]+/g, ' ');
  } finally {
    await parser.destroy();
  }
}

describe('Notice of Cancellation (#187)', () => {
  let baseline: Awaited<ReturnType<typeof seedBaseline>>;
  let storageDir: string;
  let receiptId: string;
  const deps = () => ({ prisma, storageDir });

  beforeEach(async () => {
    await resetDb(prisma);
    baseline = await seedBaseline(prisma);
    storageDir = await mkdtemp(path.join(tmpdir(), 'gpo-notice-test-'));
    await prisma.riding.create({ data: { ridingNumber: 84, name: 'Parry Sound-Muskoka', qomonApiKey: 'x' } });
    const contact = await fixtureContact(prisma, {
      data: {
        name: 'Dana Donor',
        email: 'dana@example.org',
        addresses: [
          { housenumber: '1', street: 'Main St', city: 'Huntsville', state: 'ON', postalcode: 'P1H1A1', country: 'CA' },
        ] as Prisma.InputJsonValue,
      },
    });
    const c = await createTestContribution(prisma, {
      qomonTransactionId: 1n,
      contactId: contact.id,
      amountCents: 12_500,
      acceptedAt: new Date('2026-03-01T17:00:00Z'),
    });
    await withChangeLog(prisma, { userId: baseline.cfoUserId, reason: 'seed metadata' }, async (ctx) => {
      const after = await ctx.tx.contribution.update({
        where: { id: c.id },
        data: { periodId: baseline.periodId, entityKind: 'CA', ridingNumber: 84, receivedBy: 'GPO' },
      });
      await ctx.log({ subjectType: 'Contribution', subjectId: c.id, after });
    });
    receiptId = (
      await issueReceipt(deps(), { contributionId: c.id, actorUserId: baseline.cfoUserId, reason: 'issue' })
    ).id;
  });

  afterEach(async () => {
    await rm(storageDir, { recursive: true, force: true });
  });

  const signatory = () =>
    setPartyCfoSignatory(prisma, { userId: baseline.cfoUserId, reason: 'signatory' }, {
      partyCfoName: 'Pat Treasurer',
      partyCfoPhone: '416-555-0100',
    });

  const generate = (overrides: Partial<Parameters<typeof generateCancellationNotice>[1]> = {}) =>
    generateCancellationNotice(deps(), {
      receiptId,
      actorUserId: baseline.cfoUserId,
      reason: 'notice for the donor',
      reasonCategory: 'OVER_CONTRIBUTION',
      explanation: 'The contributor gave more than the annual limit to this association.',
      refundChequeEnclosed: true,
      replacementReceiptEnclosed: false,
      now: new Date('2026-04-02T15:00:00Z'),
      ...overrides,
    });

  async function noticeText(): Promise<string> {
    const notice = await findLatestCancellationNotice(prisma, receiptId);
    return pdfText(await readFile(path.join(storageDir, notice!.artifact.uri)));
  }

  it('carries every field on EO’s sample form, filled from the receipt', async () => {
    await signatory();
    await cancelReceipt(deps(), { receiptId, actorUserId: baseline.cfoUserId, reason: 'over the limit' });
    await generate();
    const receipt = await prisma.receipt.findUniqueOrThrow({ where: { id: receiptId } });
    const text = await noticeText();

    for (const expected of [
      'Notice of Cancellation',
      // the party
      'Green Party of Ontario',
      'PO Box 1132 Station F',
      'Toronto, ON M4Y 2T8',
      // the contributor
      'Dana Donor',
      'dana@example.org',
      '1 Main St',
      'Huntsville ON P1H1A1',
      // the cancelled receipt
      `Receipt number ${receipt.receiptNumber}`,
      `Issued by ${testAssociationName(84)}`,
      'Amount of contribution $125.00',
      'Form of contribution Monetary',
      'Date contribution accepted 2026-03-01',
      `Date receipt issued ${etIsoDate(receipt.issueDate)}`,
      // the reason, with every category listed
      ...Object.values(CANCELLATION_REASON_LABELS),
      'Explanation The contributor gave more than the annual limit to this association.',
      // enclosures
      'Refund cheque',
      'Replacement receipt',
      // the party CFO
      'Name Pat Treasurer',
      'Telephone 416-555-0100',
      'Signature',
      'Date 2026-04-02',
    ]) {
      expect(text).toContain(expected);
    }
  });

  it('is kept apart from the stamped copy, append-only, and change-logged', async () => {
    await signatory();
    await cancelReceipt(deps(), { receiptId, actorUserId: baseline.cfoUserId, reason: 'cancel' });
    const first = await generate();
    const second = await generate({ reasonCategory: 'OTHER', explanation: 'Corrected wording.' });

    const copy = await findCancelledCopy(prisma, receiptId);
    expect(copy?.artifactId).toBeTruthy();
    expect([first.artifactId, second.artifactId]).not.toContain(copy!.artifactId);
    expect((await findLatestCancellationNotice(prisma, receiptId))!.id).toBe(second.id);
    expect(second).toMatchObject({ signedByName: 'Pat Treasurer', signedByPhone: '416-555-0100' });

    const entry = await prisma.changeLogEntry.findFirstOrThrow({
      where: { subjectType: 'CancellationNotice', subjectId: first.id },
    });
    expect(entry.reason).toBe('notice for the donor');

    await expect(
      withChangeLog(prisma, { userId: baseline.cfoUserId, reason: 'tamper' }, async (ctx) => {
        await ctx.tx.cancellationNotice.update({ where: { id: first.id }, data: { explanation: 'changed' } });
        await ctx.log({ subjectType: 'CancellationNotice', subjectId: first.id });
      }),
    ).rejects.toThrow(/immutable/);
  });

  it('prints the replacement receipt’s number when one is enclosed', async () => {
    await signatory();
    const { newReceiptId } = await reissueReceipt(deps(), {
      receiptId,
      actorUserId: baseline.cfoUserId,
      reason: 'wrong address',
    });
    const replacement = await prisma.receipt.findUniqueOrThrow({ where: { id: newReceiptId } });
    const notice = await generate({ reasonCategory: 'CORRECTION', refundChequeEnclosed: false, replacementReceiptEnclosed: true });
    expect(notice.replacementReceiptNumber).toBe(replacement.receiptNumber);
    expect(await noticeText()).toContain(`Replacement receipt (number ${replacement.receiptNumber})`);
  });

  it('refuses a receipt that is not cancelled, a missing signatory, and a blank explanation', async () => {
    await expect(generate()).rejects.toThrow(/not cancelled/);
    await cancelReceipt(deps(), { receiptId, actorUserId: baseline.cfoUserId, reason: 'cancel' });
    await expect(generate()).rejects.toThrow(/party CFO's name and phone are not recorded/);
    await signatory();
    await expect(generate({ explanation: '   ' })).rejects.toThrow(/explanation/);
    expect(await prisma.cancellationNotice.count()).toBe(0);
  });
});
