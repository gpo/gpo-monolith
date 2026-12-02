import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFParse } from 'pdf-parse';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withChangeLog } from '../changelog/write.js';
import { reissueReceipt } from '../corrections/cancel.js';
import { reprintReceipt } from '../corrections/reprint.js';
import type { Prisma } from '../generated/prisma/index.js';
import {
  createTestContribution,
  fixtureContact,
  resetDb,
  seedBaseline,
  seedCampaignName,
  testAssociationName,
  testPrisma,
} from '../test/db.js';
import { issueReceipt } from './issue.js';
import {
  MissingRecipientNameError,
  PARTY_LEGAL_NAME,
  RecipientNameError,
  listRecipientNames,
  resolveRecipientNames,
  setAssociationName,
  setCampaignName,
} from './recipient.js';

const prisma = testPrisma();

async function pdfText(bytes: Buffer): Promise<string> {
  const parser = new PDFParse({ data: new Uint8Array(bytes) });
  try {
    return (await parser.getText()).text;
  } finally {
    await parser.destroy();
  }
}

describe('receipt recipients come from the contribution (#185)', () => {
  let baseline: Awaited<ReturnType<typeof seedBaseline>>;
  let storageDir: string;
  let contactId: string;
  const ELECTION = 70;

  beforeEach(async () => {
    await resetDb(prisma);
    baseline = await seedBaseline(prisma);
    storageDir = await mkdtemp(path.join(tmpdir(), 'gpo-recipient-test-'));
    await prisma.period.create({
      data: {
        id: ELECTION,
        name: '2026 General Election',
        kind: 'GENERAL_ELECTION',
        startsAt: new Date('2026-01-01T05:00:00Z'),
        endsAt: new Date('2027-01-01T05:00:00Z'),
      },
    });
    await prisma.riding.create({ data: { ridingNumber: 84, name: 'Parry Sound-Muskoka', qomonApiKey: 'x' } });
    contactId = (
      await fixtureContact(prisma, {
        data: {
          name: 'Dana Donor',
          addresses: [
            { housenumber: '1', street: 'Main St', city: 'Toronto', state: 'ON', postalcode: 'M1M1M1', country: 'CA' },
          ] as Prisma.InputJsonValue,
        },
      })
    ).id;
  });

  afterEach(async () => {
    await rm(storageDir, { recursive: true, force: true });
  });

  let nextTransactionId = 1;
  async function contribution(fields: Record<string, unknown>) {
    const c = await createTestContribution(prisma, {
      qomonTransactionId: BigInt(nextTransactionId++),
      contactId,
      amountCents: 5_000,
      acceptedAt: new Date('2026-03-01T12:00:00Z'),
    });
    await withChangeLog(prisma, { userId: baseline.cfoUserId, reason: 'seed metadata' }, async (ctx) => {
      const after = await ctx.tx.contribution.update({
        where: { id: c.id },
        data: { periodId: baseline.periodId, entityKind: 'PARTY', receivedBy: 'GPO', ...fields },
      });
      await ctx.log({ subjectType: 'Contribution', subjectId: c.id, after });
    });
    return c;
  }

  const issue = (contributionId: string) =>
    issueReceipt({ prisma, storageDir }, { contributionId, actorUserId: baseline.cfoUserId, reason: 'issue' });

  async function receiptText(receiptId: string): Promise<string> {
    const r = await prisma.receipt.findUniqueOrThrow({ where: { id: receiptId }, include: { pdfArtifact: true } });
    return pdfText(await readFile(path.join(storageDir, r.pdfArtifact!.uri)));
  }

  it('resolves the party, an association, a campaign, and a leadership contestant', async () => {
    await seedCampaignName(prisma, ELECTION, 47, '047 - Campaign to Elect Aislinn Clancy - 2025');
    const contestant = await withChangeLog(prisma, { userId: null, reason: 'seed' }, async (ctx) => {
      const c = await ctx.tx.leadershipContestant.create({ data: { name: 'Ana Leader', contestName: '2026' } });
      await ctx.log({ subjectType: 'LeadershipContestant', subjectId: c.id });
      return c;
    });
    const names = await resolveRecipientNames(prisma, [
      { entityKind: 'PARTY', ridingNumber: null, periodId: 67, leadershipContestantId: null },
      { entityKind: 'CA', ridingNumber: 84, periodId: 67, leadershipContestantId: null },
      { entityKind: 'CAMPAIGN', ridingNumber: 47, periodId: ELECTION, leadershipContestantId: null },
      { entityKind: 'LEADERSHIP', ridingNumber: null, periodId: 67, leadershipContestantId: contestant.id },
    ]);
    expect([...names.values()]).toEqual([
      PARTY_LEGAL_NAME,
      testAssociationName(84),
      '047 - Campaign to Elect Aislinn Clancy - 2025',
      'Ana Leader',
    ]);
  });

  it('names every missing legal name at once', async () => {
    const err = await resolveRecipientNames(prisma, [
      { entityKind: 'CAMPAIGN', ridingNumber: 84, periodId: ELECTION, leadershipContestantId: null },
      { entityKind: 'CAMPAIGN', ridingNumber: 12, periodId: ELECTION, leadershipContestantId: null },
    ]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MissingRecipientNameError);
    expect((err as MissingRecipientNameError).missing).toEqual([
      'the campaign in riding 084 Parry Sound-Muskoka for 2026 General Election',
      'the campaign in riding 012 for 2026 General Election',
    ]);
  });

  it('records the recipient on the receipt and prints it on every portion', async () => {
    const c = await contribution({ entityKind: 'CA', ridingNumber: 84 });
    const issued = await issue(c.id);
    const receipt = await prisma.receipt.findUniqueOrThrow({ where: { id: issued.id } });
    expect(receipt.recipientName).toBe(testAssociationName(84));
    const text = await receiptText(issued.id);
    expect(text.split(`Received By: ${testAssociationName(84)}`).length - 1).toBe(3);
  });

  it('refuses a receipt for an entity with no legal name, before any write, and says which name', async () => {
    const c = await contribution({ entityKind: 'CAMPAIGN', ridingNumber: 84, periodId: ELECTION });
    const counter = (await prisma.receiptSequence.findUniqueOrThrow({ where: { prefix: 'GPO-' } })).counter;

    await expect(issue(c.id)).rejects.toThrow(/the campaign in riding 084 Parry Sound-Muskoka for 2026 General Election/);
    expect(await prisma.receipt.count()).toBe(0);
    expect((await prisma.receiptSequence.findUniqueOrThrow({ where: { prefix: 'GPO-' } })).counter).toBe(counter);

    await seedCampaignName(prisma, ELECTION, 84);
    const issued = await issue(c.id);
    expect((await prisma.receipt.findUniqueOrThrow({ where: { id: issued.id } })).recipientName).toMatch(
      /^084 - Campaign to Elect/,
    );
  });

  it('keeps the printed name: a later rename changes new receipts, not issued ones or their reprints', async () => {
    const c = await contribution({ entityKind: 'CA', ridingNumber: 84 });
    const issued = await issue(c.id);
    await setAssociationName(prisma, {
      ridingNumber: 84,
      name: '084 Parry Sound Muskoka',
      actorUserId: baseline.cfoUserId,
      reason: 'legal name per EO',
    });

    const reprint = await reprintReceipt(
      { prisma, storageDir },
      { receiptId: issued.id, kind: 'LOST_COPY', actorUserId: baseline.cfoUserId, reason: 'donor lost it' },
    );
    const artifact = await prisma.artifact.findUniqueOrThrow({ where: { id: reprint.artifactId } });
    const reprintText = await pdfText(await readFile(path.join(storageDir, artifact.uri)));
    expect(reprintText).toContain(`Received By: ${testAssociationName(84)}`);

    const reissued = await reissueReceipt(
      { prisma, storageDir },
      { receiptId: issued.id, actorUserId: baseline.cfoUserId, reason: 'reissue' },
    );
    expect((await prisma.receipt.findUniqueOrThrow({ where: { id: issued.id } })).recipientName).toBe(
      testAssociationName(84),
    );
    expect((await prisma.receipt.findUniqueOrThrow({ where: { id: reissued.newReceiptId } })).recipientName).toBe(
      '084 Parry Sound Muskoka',
    );
  });

  it('a receipt’s recorded recipient never changes (invariant 7)', async () => {
    const issued = await issue((await contribution({})).id);
    await expect(
      withChangeLog(prisma, { userId: baseline.cfoUserId, reason: 'tamper' }, async (ctx) => {
        await ctx.tx.receipt.update({ where: { id: issued.id }, data: { recipientName: 'Someone else' } });
        await ctx.log({ subjectType: 'Receipt', subjectId: issued.id });
      }),
    ).rejects.toThrow(/invariant 7/);
  });

  it('prints a long legal name in full on all three portions', async () => {
    const long = '084 - Campaign to Elect Alexandra Catherine Montgomery-Fitzwilliam for Parry Sound-Muskoka - 2026';
    await seedCampaignName(prisma, ELECTION, 84, long);
    const issued = await issue((await contribution({ entityKind: 'CAMPAIGN', ridingNumber: 84, periodId: ELECTION })).id);
    const text = (await receiptText(issued.id)).replace(/\s+/g, ' ');
    expect(text.split(`Received By: ${long}`).length - 1).toBe(3);
  });

  it('the registry is change-logged, refuses a blank name, and campaigns belong to elections', async () => {
    await setAssociationName(prisma, {
      ridingNumber: 84,
      name: '  084   Parry Sound Muskoka ',
      actorUserId: baseline.cfoUserId,
      reason: 'legal name per EO',
    });
    const entry = await prisma.changeLogEntry.findFirstOrThrow({
      where: { subjectType: 'AssociationName', subjectId: '84', reason: 'legal name per EO' },
    });
    expect(entry.before).toEqual({ name: testAssociationName(84) });
    expect(entry.after).toEqual({ name: '084 Parry Sound Muskoka' });

    await expect(
      setAssociationName(prisma, { ridingNumber: 84, name: '  ', actorUserId: baseline.cfoUserId, reason: 'blank' }),
    ).rejects.toBeInstanceOf(RecipientNameError);
    await expect(
      setCampaignName(prisma, {
        periodId: baseline.periodId,
        ridingNumber: 84,
        name: '084 - Campaign',
        actorUserId: baseline.cfoUserId,
        reason: 'annual',
      }),
    ).rejects.toThrow(/annual period/);

    await setCampaignName(prisma, {
      periodId: ELECTION,
      ridingNumber: 84,
      name: '084 - Campaign to Elect Pat Candidate - 2026',
      actorUserId: baseline.cfoUserId,
      reason: 'nominated',
    });
    const view = await listRecipientNames(prisma);
    expect(view.associations.find((a) => a.ridingNumber === 84)).toMatchObject({
      ridingName: 'Parry Sound-Muskoka',
      name: '084 Parry Sound Muskoka',
    });
    expect(view.campaigns).toEqual([
      expect.objectContaining({ periodId: ELECTION, periodName: '2026 General Election', ridingNumber: 84 }),
    ]);
  });
});
