import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { hashPassword } from '../auth/password.js';
import { FakeCardProcessor } from '../card-payments/fake-processor.js';
import { sweepStuckCardPayments } from '../card-payments/service.js';
import { fixtureContact, resetDb, seedBaseline, testPrisma } from '../test/db.js';

const prisma = testPrisma();
const SECRET = 'test-session-secret-at-least-32-characters-long';
const NOW = new Date('2026-06-15T16:00:00Z');

describe('card payment routes (virtual terminal, #183)', () => {
  let app: FastifyInstance;
  let processor: FakeCardProcessor;
  let baseline: Awaited<ReturnType<typeof seedBaseline>>;
  let danaId: string;

  beforeEach(async () => {
    await resetDb(prisma);
    baseline = await seedBaseline(prisma);
    await prisma.user.update({
      where: { id: baseline.adminUserId },
      data: { passwordHash: await hashPassword('admin-pass-phrase') },
    });
    await prisma.user.update({
      where: { id: baseline.designateUserId },
      data: { passwordHash: await hashPassword('designate-pass-phrase') },
    });
    await prisma.user.create({
      data: {
        email: 'volunteer@gpo.test',
        name: 'Riding Volunteer',
        roleKey: 'riding_volunteer',
        passwordHash: await hashPassword('volunteer-pass-phrase'),
        allRidings: false,
        ridingGrants: [12],
      },
    });
    await prisma.contributionLimit.create({ data: { year: 2026, bucket: 'CA', amountCents: 342_500 } });
    await prisma.riding.create({ data: { ridingNumber: 12, name: 'Brampton West', active: true, qomonApiKey: 'x' } });
    await prisma.riding.create({ data: { ridingNumber: 40, name: 'Guelph', active: true, qomonApiKey: 'x' } });
    danaId = (
      await fixtureContact(prisma, {
        data: { name: 'Dana Donor', firstName: 'Dana', lastName: 'Donor', email: 'dana@example.org' },
      })
    ).id;

    processor = new FakeCardProcessor();
    app = await buildApp({
      prisma,
      sessionSecret: SECRET,
      artifactStorageDir: '/tmp/unused',
      cardProcessor: processor,
      now: () => NOW,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  const ADMIN: [string, string] = ['admin@gpo.test', 'admin-pass-phrase'];
  const DESIGNATE: [string, string] = ['designate@gpo.test', 'designate-pass-phrase'];
  const VOLUNTEER: [string, string] = ['volunteer@gpo.test', 'volunteer-pass-phrase'];

  async function call(method: 'GET' | 'POST', url: string, who: [string, string] | null, payload?: unknown) {
    const cookies: Record<string, string> = {};
    if (who) {
      const login = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: who[0], password: who[1] } });
      const cookie = login.cookies[0]!;
      cookies[cookie.name] = cookie.value;
    }
    return app.inject({
      method,
      url,
      cookies,
      headers: { 'user-agent': 'vitest-browser/1.0' },
      ...(payload ? { payload: payload as object } : {}),
    });
  }

  async function start(who: [string, string] = ADMIN, over: Record<string, unknown> = {}) {
    return call('POST', '/card-payments', who, { contactId: danaId, optionKey: 'PARTY', amountCents: 25_000, ...over });
  }

  it('needs the charge permission, which recording payments does not give', async () => {
    expect((await call('GET', `/contacts/${danaId}/card-payment-options`, null)).statusCode).toBe(401);
    expect((await call('GET', `/contacts/${danaId}/card-payment-options`, DESIGNATE)).statusCode).toBe(403);
    expect((await start(DESIGNATE)).statusCode).toBe(403);
    expect((await call('GET', `/contacts/${danaId}/card-payment-options`, VOLUNTEER)).statusCode).toBe(200);
    const me = (await call('GET', '/auth/me', VOLUNTEER)).json();
    expect(me.can).toMatchObject({ chargeCards: true, enterPayments: false, readStripeRecords: false });
  });

  it('offers only entities open now, within the user’s ridings, with the donor’s room', async () => {
    // a confirmed and a pending party gift both count against the room
    const first = await start(ADMIN, { amountCents: 100_000 });
    await call('POST', `/card-payments/${first.json().cardPayment.id}/confirm`, ADMIN, { paymentMethodId: 'pm_card_visa' });
    await start(ADMIN, { amountCents: 50_000 });

    const res = await call('GET', `/contacts/${danaId}/card-payment-options`, ADMIN);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.contact).toMatchObject({ name: 'Dana Donor', email: 'dana@example.org' });
    const keys = body.options.map((o: { key: string }) => o.key);
    // no election period covers either riding, so no campaign is offered
    expect(keys).toEqual(['PARTY', 'CA:12', 'CA:40']);
    const party = body.options.find((o: { key: string }) => o.key === 'PARTY');
    expect(party).toMatchObject({
      periodId: baseline.periodId,
      monthlyAllowed: true,
      room: { limitCents: 500_000, givenCents: 150_000, roomCents: 350_000 },
      monthlyCapCents: Math.floor(500_000 / 12),
    });
    expect(body.summary.map((s: { label: string }) => s.label)).toEqual(['Party', 'Each constituency association']);

    const scoped = (await call('GET', `/contacts/${danaId}/card-payment-options`, VOLUNTEER)).json();
    expect(scoped.options.map((o: { key: string }) => o.key)).toEqual(['PARTY', 'CA:12']);
  });

  it('offers a campaign only while an election period covers its riding', async () => {
    await prisma.period.create({
      data: {
        id: 90,
        name: 'Guelph by-election',
        kind: 'BY_ELECTION',
        ridingNumbers: [40],
        startsAt: new Date('2026-06-01T04:00:00Z'),
        endsAt: new Date('2026-07-01T04:00:00Z'),
      },
    });
    const body = (await call('GET', `/contacts/${danaId}/card-payment-options`, ADMIN)).json();
    const campaign = body.options.find((o: { key: string }) => o.key === 'CAMPAIGN:40');
    expect(campaign).toMatchObject({ periodId: 90, monthlyAllowed: false, monthlyCapCents: null });
    expect(body.options.some((o: { key: string }) => o.key === 'CAMPAIGN:12')).toBe(false);
  });

  it('saves pending records before Stripe, then confirms them when Stripe says it succeeded', async () => {
    const res = await start();
    expect(res.statusCode).toBe(201);
    const { cardPayment } = res.json();
    expect(cardPayment).toMatchObject({ status: 'PENDING', processorMode: 'fake', amountCents: 25_000 });
    expect(cardPayment.stripePaymentIntentId).toMatch(/^pi_fake_/);

    const cp = await prisma.cardPayment.findUniqueOrThrow({
      where: { id: cardPayment.id },
      include: { payment: { include: { contributions: true } } },
    });
    expect(cp).toMatchObject({ takenByUserId: baseline.adminUserId, userAgent: 'vitest-browser/1.0' });
    expect(cp.ipAddress).toBeTruthy();
    expect(cp.payment).toMatchObject({
      source: 'VIRTUAL_TERMINAL',
      method: 'CARD',
      state: 'PENDING',
      externalRef: cardPayment.stripePaymentIntentId,
    });
    expect(cp.payment.contributions).toHaveLength(1);
    expect(cp.payment.contributions[0]).toMatchObject({
      status: 'PENDING',
      entityKind: 'PARTY',
      receivedBy: 'GPO',
      periodId: baseline.periodId,
    });

    const confirm = await call('POST', `/card-payments/${cardPayment.id}/confirm`, ADMIN, {
      paymentMethodId: 'pm_card_visa',
      cardholderName: 'Dana Donor',
    });
    expect(confirm.statusCode).toBe(200);
    expect(confirm.json()).toMatchObject({ cardPayment: { status: 'SUCCEEDED', cardholderName: 'Dana Donor' }, failure: null });

    const after = await prisma.cardPayment.findUniqueOrThrow({
      where: { id: cardPayment.id },
      include: { payment: { include: { contributions: true } } },
    });
    expect(after.payment.state).toBe('RECEIVED');
    expect(after.payment.contributions[0]!.status).toBe('ACTIVE');
    expect(after.stripeChargeId).toMatch(/^ch_fake_/);

    const email = await prisma.emailMessage.findFirstOrThrow({ where: { purpose: 'PAYMENT_CONFIRMATION' } });
    expect(email.toAddress).toBe('dana@example.org');
    expect(email.textBody).toContain('$250.00');
    expect(email.textBody).toContain('not a tax receipt');

    // the raw Stripe responses are kept, and the webhook the fake stands in for
    const records = await prisma.stripeRecord.findMany({ where: { cardPaymentId: cardPayment.id } });
    expect(records.map((r) => r.operation)).toEqual(['paymentIntents.create', 'paymentIntents.confirm']);
    expect(await prisma.workItem.count({ where: { kind: 'PAYMENT' } })).toBe(0);
  });

  it('declines void the records, after cancelling in Stripe, and log the warnings shown', async () => {
    const { cardPayment } = (await start()).json();
    const res = await call('POST', `/card-payments/${cardPayment.id}/confirm`, ADMIN, {
      paymentMethodId: 'pm_card_chargeDeclinedFraudulent',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      cardPayment: { status: 'DECLINED', declineCode: 'fraudulent', fraud: true },
      failure: { type: 'card_error', declineCode: 'fraudulent', fraud: true },
    });
    expect(processor.intents.get(cardPayment.stripePaymentIntentId)!.status).toBe('canceled');

    const cp = await prisma.cardPayment.findUniqueOrThrow({
      where: { id: cardPayment.id },
      include: { payment: { include: { contributions: true } } },
    });
    expect(cp.payment.state).toBe('VOIDED');
    expect(cp.payment.contributions[0]!.status).toBe('VOIDED');

    const log = await prisma.changeLogEntry.findMany({ where: { subjectType: 'CardPayment', subjectId: cardPayment.id } });
    const reasons = log.map((e) => e.reason);
    expect(reasons.some((r) => r.startsWith('card declined: fraudulent'))).toBe(true);
    expect(reasons.some((r) => r.startsWith('fraud warning shown'))).toBe(true);
    expect(reasons.some((r) => r.startsWith('retry warning shown'))).toBe(true);

    // a declined attempt is closed: it cannot be confirmed again
    expect(
      (await call('POST', `/card-payments/${cardPayment.id}/confirm`, ADMIN, { paymentMethodId: 'pm_card_visa' })).statusCode,
    ).toBe(409);
  });

  it('an ordinary decline shows only the retry warning', async () => {
    const { cardPayment } = (await start()).json();
    const res = await call('POST', `/card-payments/${cardPayment.id}/confirm`, ADMIN, {
      paymentMethodId: 'pm_card_chargeDeclinedInsufficientFunds',
    });
    expect(res.json().failure).toMatchObject({ declineCode: 'insufficient_funds', fraud: false });
    const reasons = (
      await prisma.changeLogEntry.findMany({ where: { subjectType: 'CardPayment', subjectId: cardPayment.id } })
    ).map((e) => e.reason);
    expect(reasons.some((r) => r.startsWith('fraud warning'))).toBe(false);
    expect(reasons.some((r) => r.startsWith('retry warning'))).toBe(true);
  });

  it('a 3D Secure request on a MOTO payment fails it rather than leaving it hanging', async () => {
    const { cardPayment } = (await start()).json();
    const res = await call('POST', `/card-payments/${cardPayment.id}/confirm`, ADMIN, {
      paymentMethodId: 'pm_card_authenticationRequired',
    });
    expect(res.json()).toMatchObject({ cardPayment: { status: 'FAILED' }, failure: { code: 'authentication_required' } });
  });

  it('voids at once when Stripe cannot create the payment', async () => {
    processor.failNext.create = 1;
    const res = await start();
    expect(res.statusCode).toBe(502);
    expect(res.json().cardPayment.status).toBe('FAILED');
    const payment = await prisma.payment.findFirstOrThrow({ where: { source: 'VIRTUAL_TERMINAL' } });
    expect(payment.state).toBe('VOIDED');
  });

  it('refuses an entity the form does not offer, but not an amount over the room', async () => {
    expect((await start(ADMIN, { optionKey: 'CAMPAIGN:12' })).statusCode).toBe(422);
    expect((await start(VOLUNTEER, { optionKey: 'CA:40' })).statusCode).toBe(422);
    // the cap is the form's job; the server takes it and B2 catches the excess
    expect((await start(ADMIN, { amountCents: 900_000 })).statusCode).toBe(201);
    expect((await start(ADMIN, { frequency: 'MONTHLY' })).statusCode).toBe(422);
  });

  it('the webhook confirms a payment whose confirm call was cut off, and a redelivery changes nothing', async () => {
    const { cardPayment } = (await start()).json();
    // the confirm reaches Stripe but the answer is lost
    const intent = processor.intents.get(cardPayment.stripePaymentIntentId)!;
    await processor.confirmIntent(intent.id, { paymentMethodId: 'pm_card_visa', idempotencyKey: 'x', cardholderName: 'Pat Payer' });

    const event = processor.eventFor(intent.id, 'payment_intent.succeeded');
    const hook = await app.inject({ method: 'POST', url: '/webhooks/stripe', headers: { ...event.headers, 'content-type': 'application/json' }, payload: event.rawBody });
    expect(hook.statusCode).toBe(200);
    expect(hook.json()).toEqual({ handled: true });
    const again = await app.inject({ method: 'POST', url: '/webhooks/stripe', headers: { ...event.headers, 'content-type': 'application/json' }, payload: event.rawBody });
    expect(again.statusCode).toBe(200);

    const cp = await prisma.cardPayment.findUniqueOrThrow({ where: { id: cardPayment.id } });
    expect(cp).toMatchObject({ status: 'SUCCEEDED', cardholderName: 'Pat Payer', cardholderMismatch: true });
    // the name mismatch is a non-blocking work item, opened once
    const items = await prisma.workItem.findMany({ where: { kind: 'PAYMENT' } });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ ruleRef: 'CARD_NAME', subjectType: 'CardPayment', subjectId: cp.id, contactId: danaId });
    expect(await prisma.emailMessage.count({ where: { purpose: 'PAYMENT_CONFIRMATION' } })).toBe(1);
    // the event is stored once, exactly as received
    const stored = await prisma.stripeRecord.findMany({ where: { source: 'webhook' } });
    expect(stored).toHaveLength(1);
    expect(stored[0]!.body).toBe(event.rawBody);
  });

  it('refuses a webhook that does not verify', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/stripe',
      headers: { 'stripe-signature': 'forged', 'content-type': 'application/json' },
      payload: '{}',
    });
    expect(res.statusCode).toBe(400);
  });

  it('the sweep cancels an abandoned payment in Stripe before voiding it, and confirms one that succeeded', async () => {
    const abandoned = (await start()).json().cardPayment;
    const succeeded = (await start()).json().cardPayment;
    await processor.confirmIntent(succeeded.stripePaymentIntentId, { paymentMethodId: 'pm_card_visa', idempotencyKey: 'y' });
    const recent = (await start()).json().cardPayment;

    const hourAgo = new Date(Date.now() - 61 * 60 * 1000);
    await prisma.cardPayment.updateMany({ where: { id: { in: [abandoned.id, succeeded.id] } }, data: { createdAt: hourAgo } });

    const result = await sweepStuckCardPayments(prisma, processor);
    expect(result).toMatchObject({ checked: 2, confirmed: 1, voided: 1 });
    expect(processor.intents.get(abandoned.stripePaymentIntentId)!.status).toBe('canceled');
    expect((await prisma.cardPayment.findUniqueOrThrow({ where: { id: abandoned.id } })).status).toBe('ABANDONED');
    expect((await prisma.cardPayment.findUniqueOrThrow({ where: { id: succeeded.id } })).status).toBe('SUCCEEDED');
    expect((await prisma.cardPayment.findUniqueOrThrow({ where: { id: recent.id } })).status).toBe('PENDING');
  });

  it('only the person who started a payment can complete it, and only within their ridings', async () => {
    const { cardPayment } = (await start(VOLUNTEER, { optionKey: 'CA:12' })).json();
    expect(
      (await call('POST', `/card-payments/${cardPayment.id}/confirm`, ADMIN, { paymentMethodId: 'pm_card_visa' })).statusCode,
    ).toBe(403);
    expect(
      (await call('POST', `/card-payments/${cardPayment.id}/confirm`, VOLUNTEER, { paymentMethodId: 'pm_card_visa' })).statusCode,
    ).toBe(200);
  });

  it('keeps raw Stripe records append-only and out of read-all', async () => {
    const { cardPayment } = (await start()).json();
    // an administrator can take payments but not read the raw records
    expect((await call('GET', `/card-payments/${cardPayment.id}/stripe-records`, ADMIN)).statusCode).toBe(403);
    const record = await prisma.stripeRecord.findFirstOrThrow({ where: { cardPaymentId: cardPayment.id } });
    await expect(prisma.stripeRecord.update({ where: { id: record.id }, data: { body: 'edited' } })).rejects.toThrow(
      /never updated or deleted/,
    );
    await expect(prisma.stripeRecord.delete({ where: { id: record.id } })).rejects.toThrow(/never updated or deleted/);
  });

  it('shows a pending contribution as pending on the contributor page', async () => {
    await start();
    const detail = (await call('GET', `/contacts/${danaId}`, ADMIN)).json();
    expect(detail.contributions.map((c: { status: string }) => c.status)).toEqual(['PENDING']);
  });
});
