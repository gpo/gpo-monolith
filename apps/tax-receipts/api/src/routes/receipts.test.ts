import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { setPartyCfoSignatory } from '../receipts/settings.js';
import { setKillSwitch } from '../auth/kill-switch.js';
import { hashPassword } from '../auth/password.js';
import { withChangeLog } from '../changelog/write.js';
import { DevEmailProvider } from '../delivery/dev-provider.js';
import { dispatchPendingEmails } from '../delivery/dispatcher.js';
import { resetDb, seedBaseline, testPrisma, createTestContribution, fixtureContact } from '../test/db.js';

const prisma = testPrisma();
const SECRET = 'test-session-secret-at-least-32-characters-long';

describe('receipt routes (ticket 3.1)', () => {
  let app: FastifyInstance;
  let baseline: Awaited<ReturnType<typeof seedBaseline>>;
  let storageDir: string;
  let contributionId: string;

  beforeEach(async () => {
    await resetDb(prisma);
    baseline = await seedBaseline(prisma);
    await prisma.user.update({
      where: { id: baseline.adminUserId },
      data: { passwordHash: await hashPassword('admin-pass-phrase') },
    });
    await prisma.user.update({
      where: { id: baseline.cfoUserId },
      data: { passwordHash: await hashPassword('cfo-pass-phrase') },
    });

    const contact = await fixtureContact(prisma, {
      data: {
        qomonContactId: 1n,
        name: 'Dana Donor',
        addresses: [
          { housenumber: '1', street: 'Main St', city: 'Toronto', state: 'ON', postalcode: 'M1M1M1', country: 'CA' },
        ],
      },
    });
    const contribution = await createTestContribution(prisma, {
        qomonTransactionId: 1n,
        contactId: contact.id,
        amountCents: 5_000,
        acceptedAt: new Date('2026-03-01T12:00:00Z'),
      });
    contributionId = contribution.id;
    await withChangeLog(prisma, { userId: baseline.cfoUserId, reason: 'seed metadata' }, async (ctx) => {
      const after = await ctx.tx.contribution.update({ where: { id: contributionId }, data: { periodId: baseline.periodId, entityKind: 'PARTY', receivedBy: 'GPO' } });
      await ctx.log({ subjectType: 'Contribution', subjectId: contributionId, after });
    });

    storageDir = await mkdtemp(path.join(tmpdir(), 'gpo-receipts-route-test-'));
    app = await buildApp({ prisma, sessionSecret: SECRET, artifactStorageDir: storageDir });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await rm(storageDir, { recursive: true, force: true });
  });

  async function login(email: string, password: string) {
    const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { email, password } });
    return res.cookies[0]!;
  }

  it('requires authentication', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/contributions/${contributionId}/receipts`,
      payload: { reason: 'no session' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('403s an administrator: only the party CFO (or a designate) may issue', async () => {
    const cookie = await login('admin@gpo.test', 'admin-pass-phrase');
    const res = await app.inject({
      method: 'POST',
      url: `/contributions/${contributionId}/receipts`,
      cookies: { [cookie.name]: cookie.value },
      payload: { reason: 'not allowed' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('lets the party CFO issue a receipt and fetch its PDF', async () => {
    const cookie = await login('cfo@gpo.test', 'cfo-pass-phrase');
    const issued = await app.inject({
      method: 'POST',
      url: `/contributions/${contributionId}/receipts`,
      cookies: { [cookie.name]: cookie.value },
      payload: { reason: 'annual receipt' },
    });
    expect(issued.statusCode).toBe(201);
    const body = issued.json();
    expect(body.receiptNumber).toBe('GPO-00402510');

    const pdf = await app.inject({
      method: 'GET',
      url: `/receipts/${body.id}/pdf`,
      cookies: { [cookie.name]: cookie.value },
    });
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
  });

  it('423s while the kill switch is engaged', async () => {
    await withChangeLog(prisma, { userId: baseline.cfoUserId, reason: 'EO request' }, async (ctx) => {
      await ctx.tx.issuanceKillSwitch.update({
        where: { id: 'singleton' },
        data: { engaged: true, engagedAt: new Date(), engagedBy: baseline.cfoUserId, reason: 'EO request' },
      });
      await ctx.log({ subjectType: 'IssuanceKillSwitch', subjectId: 'singleton' });
    });

    const cookie = await login('cfo@gpo.test', 'cfo-pass-phrase');
    const res = await app.inject({
      method: 'POST',
      url: `/contributions/${contributionId}/receipts`,
      cookies: { [cookie.name]: cookie.value },
      payload: { reason: 'blocked' },
    });
    expect(res.statusCode).toBe(423);
  });

  it('lets the party CFO record a foreign receipt number, with no PDF to fetch', async () => {
    const cookie = await login('cfo@gpo.test', 'cfo-pass-phrase');
    const res = await app.inject({
      method: 'POST',
      url: `/contributions/${contributionId}/receipts/foreign`,
      cookies: { [cookie.name]: cookie.value },
      payload: { reason: 'EO-stock book #4, slip 12', receiptNumber: 'EOSTOCK-000412' },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.receiptNumber).toBe('EOSTOCK-000412');

    const pdf = await app.inject({
      method: 'GET',
      url: `/receipts/${body.id}/pdf`,
      cookies: { [cookie.name]: cookie.value },
    });
    expect(pdf.statusCode).toBe(404);
  });

  it('403s an administrator recording a foreign receipt: only the party CFO (or a designate) may issue', async () => {
    const cookie = await login('admin@gpo.test', 'admin-pass-phrase');
    const res = await app.inject({
      method: 'POST',
      url: `/contributions/${contributionId}/receipts/foreign`,
      cookies: { [cookie.name]: cookie.value },
      payload: { reason: 'not allowed', receiptNumber: 'EOSTOCK-1' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('400s a foreign receipt number that looks like the tool\'s own sequence format', async () => {
    const cookie = await login('cfo@gpo.test', 'cfo-pass-phrase');
    const res = await app.inject({
      method: 'POST',
      url: `/contributions/${contributionId}/receipts/foreign`,
      cookies: { [cookie.name]: cookie.value },
      payload: { reason: 'mistaken format', receiptNumber: 'GPO-00000001' },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('combined receipt route (EO evaluation rows 43, 46)', () => {
  let app: FastifyInstance;
  let baseline: Awaited<ReturnType<typeof seedBaseline>>;
  let storageDir: string;
  let firstContributionId: string;
  let secondContributionId: string;
  let goodsContributionId: string;

  beforeEach(async () => {
    await resetDb(prisma);
    baseline = await seedBaseline(prisma);
    await prisma.user.update({
      where: { id: baseline.adminUserId },
      data: { passwordHash: await hashPassword('admin-pass-phrase') },
    });
    await prisma.user.update({
      where: { id: baseline.cfoUserId },
      data: { passwordHash: await hashPassword('cfo-pass-phrase') },
    });
    await prisma.user.create({
      data: {
        email: 'bookkeeper@gpo.test',
        name: 'Bookkeeper',
        roleKey: 'bookkeeper',
        passwordHash: await hashPassword('bookkeeper-pass-phrase'),
        allRidings: true,
      },
    });

    const contact = await fixtureContact(prisma, {
      data: {
        qomonContactId: 1n,
        name: 'Dana Donor',
        addresses: [
          { housenumber: '1', street: 'Main St', city: 'Toronto', state: 'ON', postalcode: 'M1M1M1', country: 'CA' },
        ],
      },
    });
    const firstContribution = await createTestContribution(prisma, { qomonTransactionId: 1n, contactId: contact.id, amountCents: 5_000, acceptedAt: new Date('2026-03-01T12:00:00Z') });
    const secondContribution = await createTestContribution(prisma, { qomonTransactionId: 2n, contactId: contact.id, amountCents: 3_000, acceptedAt: new Date('2026-03-05T12:00:00Z') });
    const goodsContribution = await createTestContribution(prisma, { qomonTransactionId: 3n, contactId: contact.id, amountCents: 2_000, acceptedAt: new Date('2026-03-07T12:00:00Z') });
    firstContributionId = firstContribution.id;
    secondContributionId = secondContribution.id;
    goodsContributionId = goodsContribution.id;
    for (const contributionId of [firstContribution.id, secondContribution.id, goodsContribution.id]) {
      await withChangeLog(prisma, { userId: baseline.cfoUserId, reason: 'seed metadata' }, async (ctx) => {
        const after = await ctx.tx.contribution.update({
          where: { id: contributionId },
          data: { periodId: baseline.periodId, entityKind: 'PARTY', receivedBy: 'GPO', goodsServices: contributionId === goodsContribution.id },
        });
        await ctx.log({ subjectType: 'Contribution', subjectId: contributionId, after });
      });
    }

    storageDir = await mkdtemp(path.join(tmpdir(), 'gpo-receipts-allocate-test-'));
    app = await buildApp({ prisma, sessionSecret: SECRET, artifactStorageDir: storageDir });
    await app.ready();

  });

  afterEach(async () => {
    await app.close();
    await rm(storageDir, { recursive: true, force: true });
  });

  async function login(email: string, password: string) {
    const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { email, password } });
    return res.cookies[0]!;
  }

  it('requires authentication', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/receipts',
      payload: { contributionIds: [firstContributionId, secondContributionId], reason: 'no session' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('403s a role that may correct but not issue', async () => {
    const cookie = await login('admin@gpo.test', 'admin-pass-phrase');
    const res = await app.inject({
      method: 'POST',
      url: '/receipts',
      cookies: { [cookie.name]: cookie.value },
      payload: { contributionIds: [firstContributionId, secondContributionId], reason: 'not allowed' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('issues one receipt carrying both contributions, one allocation each', async () => {
    const cookie = await login('cfo@gpo.test', 'cfo-pass-phrase');
    const res = await app.inject({
      method: 'POST',
      url: '/receipts',
      cookies: { [cookie.name]: cookie.value },
      payload: {
        contributionIds: [secondContributionId, firstContributionId],
        reason: 'combine for the year',
      },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().amountCents).toBe(8_000);

    const allocations = await prisma.receiptAllocation.findMany({ where: { receiptId: res.json().id }, orderBy: { amountCents: 'desc' } });
    expect(allocations.map((a) => [a.contributionId, a.amountCents])).toEqual([
      [firstContributionId, 5_000],
      [secondContributionId, 3_000],
    ]);
  });

  it('400s a combination that mixes monetary and goods and services', async () => {
    const cookie = await login('cfo@gpo.test', 'cfo-pass-phrase');
    const res = await app.inject({
      method: 'POST',
      url: '/receipts',
      cookies: { [cookie.name]: cookie.value },
      payload: { contributionIds: [firstContributionId, goodsContributionId], reason: 'mixed' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('contribution type');
    expect(await prisma.receipt.count()).toBe(0);
  });

  it('400s fewer than two contributions (one is an ordinary receipt)', async () => {
    const cookie = await login('cfo@gpo.test', 'cfo-pass-phrase');
    const res = await app.inject({
      method: 'POST',
      url: '/receipts',
      cookies: { [cookie.name]: cookie.value },
      payload: { contributionIds: [firstContributionId], reason: 'just one' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('400s a contribution already fully receipted', async () => {
    const cookie = await login('cfo@gpo.test', 'cfo-pass-phrase');
    await app.inject({
      method: 'POST',
      url: `/contributions/${firstContributionId}/receipts`,
      cookies: { [cookie.name]: cookie.value },
      payload: { reason: 'single first' },
    });
    const res = await app.inject({
      method: 'POST',
      url: '/receipts',
      cookies: { [cookie.name]: cookie.value },
      payload: { contributionIds: [firstContributionId, secondContributionId], reason: 'too late' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('nothing left to receipt');
  });
});

describe('receipt correction routes: cancel / reissue (ticket 3.10)', () => {
  let app: FastifyInstance;
  let baseline: Awaited<ReturnType<typeof seedBaseline>>;
  let storageDir: string;
  let receiptId: string;

  beforeEach(async () => {
    await resetDb(prisma);
    baseline = await seedBaseline(prisma);
    await prisma.user.update({
      where: { id: baseline.adminUserId },
      data: { passwordHash: await hashPassword('admin-pass-phrase') },
    });
    await prisma.user.update({
      where: { id: baseline.cfoUserId },
      data: { passwordHash: await hashPassword('cfo-pass-phrase') },
    });
    await prisma.user.create({
      data: {
        email: 'bookkeeper@gpo.test',
        name: 'Bookkeeper',
        roleKey: 'bookkeeper',
        passwordHash: await hashPassword('bookkeeper-pass-phrase'),
        allRidings: true,
      },
    });

    const contact = await fixtureContact(prisma, {
      data: {
        qomonContactId: 1n,
        name: 'Dana Donor',
        addresses: [
          { housenumber: '1', street: 'Main St', city: 'Toronto', state: 'ON', postalcode: 'M1M1M1', country: 'CA' },
        ],
      },
    });
    const contribution = await createTestContribution(prisma, { qomonTransactionId: 1n, contactId: contact.id, amountCents: 5_000, acceptedAt: new Date('2026-03-01T12:00:00Z') });
    await withChangeLog(prisma, { userId: baseline.cfoUserId, reason: 'seed metadata' }, async (ctx) => {
      const after = await ctx.tx.contribution.update({ where: { id: contribution.id }, data: { periodId: baseline.periodId, entityKind: 'PARTY', receivedBy: 'GPO' } });
      await ctx.log({ subjectType: 'Contribution', subjectId: contribution.id, after });
    });

    storageDir = await mkdtemp(path.join(tmpdir(), 'gpo-receipts-correction-test-'));
    app = await buildApp({ prisma, sessionSecret: SECRET, artifactStorageDir: storageDir });
    await app.ready();

    const cookie = await login('cfo@gpo.test', 'cfo-pass-phrase');
    const issued = await app.inject({
      method: 'POST',
      url: `/contributions/${contribution.id}/receipts`,
      cookies: { [cookie.name]: cookie.value },
      payload: { reason: 'first receipt' },
    });
    receiptId = issued.json().id;
  });

  afterEach(async () => {
    await app.close();
    await rm(storageDir, { recursive: true, force: true });
  });

  async function login(email: string, password: string) {
    const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { email, password } });
    return res.cookies[0]!;
  }

  it('requires authentication for the preview, cancel, and reissue routes', async () => {
    for (const call of [
      { method: 'GET' as const, url: `/receipts/${receiptId}/correction-preview` },
      { method: 'POST' as const, url: `/receipts/${receiptId}/cancel`, payload: { reason: 'no session' } },
      { method: 'POST' as const, url: `/receipts/${receiptId}/reissue`, payload: { reason: 'no session' } },
    ]) {
      const res = await app.inject(call);
      expect(res.statusCode).toBe(401);
    }
  });

  it('lets any authenticated user see the correction preview (read is granted broadly)', async () => {
    const cookie = await login('bookkeeper@gpo.test', 'bookkeeper-pass-phrase');
    const res = await app.inject({
      method: 'GET',
      url: `/receipts/${receiptId}/correction-preview`,
      cookies: { [cookie.name]: cookie.value },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ receiptNumber: 'GPO-00402510', totalAmountCents: 5_000, owedToEoCount: 0 });
  });

  it('403s a role with no correct ability on Receipt for cancel and reissue', async () => {
    const cookie = await login('bookkeeper@gpo.test', 'bookkeeper-pass-phrase');
    const cancel = await app.inject({
      method: 'POST',
      url: `/receipts/${receiptId}/cancel`,
      cookies: { [cookie.name]: cookie.value },
      payload: { reason: 'not allowed' },
    });
    expect(cancel.statusCode).toBe(403);

    const reissue = await app.inject({
      method: 'POST',
      url: `/receipts/${receiptId}/reissue`,
      cookies: { [cookie.name]: cookie.value },
      payload: { reason: 'not allowed' },
    });
    expect(reissue.statusCode).toBe(403);
  });

  it('lets an administrator cancel a receipt', async () => {
    const cookie = await login('admin@gpo.test', 'admin-pass-phrase');
    const res = await app.inject({
      method: 'POST',
      url: `/receipts/${receiptId}/cancel`,
      cookies: { [cookie.name]: cookie.value },
      payload: { reason: 'donor ineligible' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().owedToEoWorkItemIds).toEqual([]);

    const receipt = await prisma.receipt.findUniqueOrThrow({ where: { id: receiptId } });
    expect(receipt.status).toBe('CANCELLED');
  });

  it('lets the party CFO reissue a receipt, taking the next sequence number', async () => {
    const cookie = await login('cfo@gpo.test', 'cfo-pass-phrase');
    const res = await app.inject({
      method: 'POST',
      url: `/receipts/${receiptId}/reissue`,
      cookies: { [cookie.name]: cookie.value },
      payload: { reason: 'address fix' },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.newReceiptNumber).toBe('GPO-00402511');
    expect(body.cancelledReceiptId).toBe(receiptId);
  });
});

describe('cancellation notice routes (EO evaluation row 62)', () => {
  let app: FastifyInstance;
  let baseline: Awaited<ReturnType<typeof seedBaseline>>;
  let storageDir: string;
  let contactId: string;
  let receiptId: string;

  const emailPayload = {
    reason: 'tell the donor',
    subject: 'Your receipt has been cancelled',
    body: 'Your receipt was issued in error and has been cancelled. The cancelled copy is attached.',
  };

  beforeEach(async () => {
    await resetDb(prisma);
    baseline = await seedBaseline(prisma);
    await prisma.user.update({
      where: { id: baseline.adminUserId },
      data: { passwordHash: await hashPassword('admin-pass-phrase') },
    });
    await prisma.user.update({
      where: { id: baseline.cfoUserId },
      data: { passwordHash: await hashPassword('cfo-pass-phrase') },
    });
    await prisma.user.create({
      data: {
        email: 'bookkeeper@gpo.test',
        name: 'Bookkeeper',
        roleKey: 'bookkeeper',
        passwordHash: await hashPassword('bookkeeper-pass-phrase'),
        allRidings: true,
      },
    });

    const contact = await fixtureContact(prisma, {
      data: {
        qomonContactId: 1n,
        name: 'Dana Donor',
        email: 'dana@example.org',
        addresses: [
          { housenumber: '1', street: 'Main St', city: 'Toronto', state: 'ON', postalcode: 'M1M1M1', country: 'CA' },
        ],
      },
    });
    contactId = contact.id;
    const contribution = await createTestContribution(prisma, { qomonTransactionId: 1n, contactId: contact.id, amountCents: 5_000, acceptedAt: new Date('2026-03-01T12:00:00Z') });
    await withChangeLog(prisma, { userId: baseline.cfoUserId, reason: 'seed metadata' }, async (ctx) => {
      const after = await ctx.tx.contribution.update({ where: { id: contribution.id }, data: { periodId: baseline.periodId, entityKind: 'PARTY', receivedBy: 'GPO' } });
      await ctx.log({ subjectType: 'Contribution', subjectId: contribution.id, after });
    });

    await setPartyCfoSignatory(prisma, { userId: baseline.cfoUserId, reason: 'signatory' }, {
      partyCfoName: 'Pat Treasurer',
      partyCfoPhone: '416-555-0100',
    });

    storageDir = await mkdtemp(path.join(tmpdir(), 'gpo-cancellation-notice-test-'));
    app = await buildApp({ prisma, sessionSecret: SECRET, artifactStorageDir: storageDir });
    await app.ready();

    const cookie = await login('cfo@gpo.test', 'cfo-pass-phrase');
    const issued = await app.inject({
      method: 'POST',
      url: `/contributions/${contribution.id}/receipts`,
      cookies: { [cookie.name]: cookie.value },
      payload: { reason: 'first receipt' },
    });
    receiptId = issued.json().id;
  });

  afterEach(async () => {
    await app.close();
    await rm(storageDir, { recursive: true, force: true });
  });

  async function login(email: string, password: string) {
    const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { email, password } });
    return res.cookies[0]!;
  }

  async function cancel() {
    const cookie = await login('admin@gpo.test', 'admin-pass-phrase');
    const res = await app.inject({
      method: 'POST',
      url: `/receipts/${receiptId}/cancel`,
      cookies: { [cookie.name]: cookie.value },
      payload: { reason: 'donor ineligible' },
    });
    expect(res.statusCode).toBe(200);
  }

  const noticePayload = {
    reasonCategory: 'INELIGIBLE_SOURCE',
    explanation: 'The contribution came from a corporation.',
    refundChequeEnclosed: true,
    replacementReceiptEnclosed: false,
    reason: 'notice for the donor',
  };

  async function generateNotice(email: string, password: string, payload: Record<string, unknown> = noticePayload) {
    const cookie = await login(email, password);
    return app.inject({
      method: 'POST',
      url: `/receipts/${receiptId}/cancellation-notice`,
      cookies: { [cookie.name]: cookie.value },
      payload,
    });
  }

  async function emailNotice(email: string, password: string) {
    const cookie = await login(email, password);
    return app.inject({
      method: 'POST',
      url: `/receipts/${receiptId}/cancellation-notice/email`,
      cookies: { [cookie.name]: cookie.value },
      payload: emailPayload,
    });
  }

  it('404s the stamped copy for a receipt that is not cancelled, then serves it once it is', async () => {
    const cookie = await login('bookkeeper@gpo.test', 'bookkeeper-pass-phrase');
    const before = await app.inject({
      method: 'GET',
      url: `/receipts/${receiptId}/cancelled-copy`,
      cookies: { [cookie.name]: cookie.value },
    });
    expect(before.statusCode).toBe(404);

    await cancel();
    const after = await app.inject({
      method: 'GET',
      url: `/receipts/${receiptId}/cancelled-copy`,
      cookies: { [cookie.name]: cookie.value },
    });
    expect(after.statusCode).toBe(200);
    expect(after.headers['content-type']).toBe('application/pdf');
    expect(after.headers['content-disposition']).toContain('GPO-00402510-cancelled.pdf');
    expect(after.rawPayload.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('generates the Notice of Cancellation for a cancelled receipt, kept apart from the stamped copy (#187)', async () => {
    expect((await generateNotice('admin@gpo.test', 'admin-pass-phrase')).statusCode).toBe(409); // still issued
    await cancel();
    expect((await generateNotice('bookkeeper@gpo.test', 'bookkeeper-pass-phrase')).statusCode).toBe(403);

    const cookie = await login('bookkeeper@gpo.test', 'bookkeeper-pass-phrase');
    const draft = await app.inject({
      method: 'GET',
      url: `/receipts/${receiptId}/cancellation-notice/draft`,
      cookies: { [cookie.name]: cookie.value },
    });
    expect(draft.statusCode).toBe(200);
    expect(draft.json()).toMatchObject({
      facts: { receiptNumber: 'GPO-00402510', issuingEntity: 'Green Party of Ontario', amountCents: 5_000 },
      signatory: { name: 'Pat Treasurer', phone: '416-555-0100' },
      notices: [],
    });
    const none = await app.inject({
      method: 'GET',
      url: `/receipts/${receiptId}/cancellation-notice`,
      cookies: { [cookie.name]: cookie.value },
    });
    expect(none.statusCode).toBe(404);

    const res = await generateNotice('admin@gpo.test', 'admin-pass-phrase');
    expect(res.statusCode).toBe(201);
    const pdf = await app.inject({
      method: 'GET',
      url: `/receipts/${receiptId}/cancellation-notice`,
      cookies: { [cookie.name]: cookie.value },
    });
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers['content-disposition']).toContain('GPO-00402510-notice-of-cancellation.pdf');
    const copy = await prisma.eOForm.findFirstOrThrow({ where: { receiptId, kind: 'CANCELLATION' } });
    const notice = await prisma.cancellationNotice.findUniqueOrThrow({ where: { id: res.json().id } });
    expect(notice.artifactId).not.toBe(copy.artifactId);

    // a replacement can't be enclosed for a receipt that was never replaced
    const replacement = await generateNotice('admin@gpo.test', 'admin-pass-phrase', {
      ...noticePayload,
      replacementReceiptEnclosed: true,
    });
    expect(replacement.statusCode).toBe(422);
    expect(replacement.json().error).toMatch(/no replacement receipt/);
  });

  it('409s emailing the notice for a receipt that is still issued', async () => {
    const res = await emailNotice('admin@gpo.test', 'admin-pass-phrase');
    expect(res.statusCode).toBe(409);
  });

  it('403s emailing the notice for a role that cannot correct receipts', async () => {
    await cancel();
    const res = await emailNotice('bookkeeper@gpo.test', 'bookkeeper-pass-phrase');
    expect(res.statusCode).toBe(403);
  });

  it('409s emailing before the Notice of Cancellation is generated', async () => {
    await cancel();
    const res = await emailNotice('admin@gpo.test', 'admin-pass-phrase');
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/no Notice of Cancellation yet/);
  });

  it('queues the notice to the donor once, attaching the notice and the stamped copy, and change-logs it', async () => {
    await cancel();
    const generated = await generateNotice('admin@gpo.test', 'admin-pass-phrase');
    const res = await emailNotice('admin@gpo.test', 'admin-pass-phrase');
    expect(res.statusCode).toBe(202);
    expect(res.json().toAddress).toBe('dana@example.org');

    const message = await prisma.emailMessage.findUniqueOrThrow({ where: { id: res.json().emailMessageId } });
    expect(message).toMatchObject({ purpose: 'CANCELLATION', receiptId, status: 'QUEUED', subject: emailPayload.subject });
    expect(message.textBody).toContain('Re: Receipt GPO-00402510');
    const copy = await prisma.eOForm.findFirstOrThrow({ where: { receiptId, kind: 'CANCELLATION' } });
    const notice = await prisma.cancellationNotice.findUniqueOrThrow({ where: { id: generated.json().id } });
    expect(message.attachments).toEqual([
      { artifactId: notice.artifactId, filename: 'GPO-00402510-notice-of-cancellation.pdf' },
      { artifactId: copy.artifactId, filename: 'GPO-00402510-cancelled.pdf' },
    ]);

    const entry = await prisma.changeLogEntry.findFirstOrThrow({
      where: { subjectType: 'Receipt', subjectId: receiptId, reason: emailPayload.reason },
    });
    expect(entry.after).toMatchObject({ cancellationNoticeEmailMessageId: message.id, toAddress: 'dana@example.org' });

    const again = await emailNotice('admin@gpo.test', 'admin-pass-phrase');
    expect(again.statusCode).toBe(409);
  });

  it('422s a donor with no email address on file', async () => {
    await withChangeLog(prisma, { userId: baseline.cfoUserId, reason: 'remove email' }, async (ctx) => {
      const after = await ctx.tx.contact.update({ where: { id: contactId }, data: { email: null } });
      await ctx.log({ subjectType: 'Contact', subjectId: contactId, after });
    });
    await cancel();
    await generateNotice('admin@gpo.test', 'admin-pass-phrase');
    const res = await emailNotice('admin@gpo.test', 'admin-pass-phrase');
    expect(res.statusCode).toBe(422);
  });

  it('is sent by the dispatcher for the cancelled receipt, even with the kill switch engaged', async () => {
    await cancel();
    await generateNotice('admin@gpo.test', 'admin-pass-phrase');
    await emailNotice('admin@gpo.test', 'admin-pass-phrase');
    await setKillSwitch(prisma, { userId: baseline.cfoUserId, reason: 'EO request' }, true);

    const provider = new DevEmailProvider();
    const result = await dispatchPendingEmails({ prisma, storageDir, liveSendingAllowed: false, provider, sleep: async () => {} });
    expect(result).toMatchObject({ sent: 1, failed: 0 });

    const message = await prisma.emailMessage.findFirstOrThrow({ where: { receiptId, purpose: 'CANCELLATION' } });
    expect(message).toMatchObject({ status: 'SENT', simulated: true });
    const receipt = await prisma.receipt.findUniqueOrThrow({ where: { id: receiptId } });
    expect(receipt).toMatchObject({ status: 'CANCELLED', deliveredAt: null });
    const entry = await prisma.changeLogEntry.findFirstOrThrow({
      where: { subjectType: 'Receipt', subjectId: receiptId, reason: { startsWith: 'cancellation notice email' } },
    });
    expect(entry.after).toMatchObject({ emailMessageId: message.id, simulated: true });
  });
});
