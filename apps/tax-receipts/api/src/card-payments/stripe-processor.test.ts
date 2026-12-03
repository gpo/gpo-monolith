import { describe, expect, it } from 'vitest';
import { WebhookSignatureError } from './processor.js';
import { formEncode, signStripeWebhook, STRIPE_API_VERSION, StripeCardProcessor } from './stripe-processor.js';

const NOW = new Date('2026-06-15T16:00:00Z');

function stubFetch(status: number, body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  }) as typeof fetch;
  return { fn, calls };
}

const INTENT = {
  id: 'pi_123',
  object: 'payment_intent',
  status: 'succeeded',
  amount: 2500,
  currency: 'cad',
  metadata: { cardPaymentId: 'cp_1' },
  latest_charge: { id: 'ch_1', object: 'charge', billing_details: { name: 'Dana Donor' } },
  last_payment_error: null,
};

describe('formEncode', () => {
  it('uses Stripe’s bracketed form encoding', () => {
    expect(
      formEncode({ amount: 100, metadata: { a: 'x y' }, expand: ['latest_charge'], payment_method_options: { card: { moto: true } }, skip: undefined }).join('&'),
    ).toBe('amount=100&metadata%5Ba%5D=x%20y&expand%5B%5D=latest_charge&payment_method_options%5Bcard%5D%5Bmoto%5D=true');
  });
});

describe('StripeCardProcessor', () => {
  it('knows test keys from live ones', () => {
    expect(new StripeCardProcessor({ secretKey: 'sk_test_1', publishableKey: 'pk_test_1' }).mode).toBe('test');
    expect(new StripeCardProcessor({ secretKey: 'sk_live_1', publishableKey: 'pk_live_1' }).mode).toBe('live');
  });

  it('confirms as a MOTO payment, with the pinned API version and an idempotency key', async () => {
    const stub = stubFetch(200, INTENT);
    const p = new StripeCardProcessor({ secretKey: 'sk_test_1', publishableKey: 'pk', fetch: stub.fn });
    const call = await p.confirmIntent('pi_123', { paymentMethodId: 'pm_1', idempotencyKey: 'k1' });
    expect(call.ok).toBe(true);
    if (!call.ok) return;
    expect(call.intent).toMatchObject({ id: 'pi_123', status: 'succeeded', latestChargeId: 'ch_1', cardholderName: 'Dana Donor' });
    expect(call.raw).toBe(JSON.stringify(INTENT));
    const { url, init } = stub.calls[0]!;
    expect(url).toBe('https://api.stripe.com/v1/payment_intents/pi_123/confirm');
    const headers = init.headers as Record<string, string>;
    expect(headers['Stripe-Version']).toBe(STRIPE_API_VERSION);
    expect(headers['Idempotency-Key']).toBe('k1');
    expect(String(init.body)).toContain('payment_method_options%5Bcard%5D%5Bmoto%5D=true');
  });

  it('returns a decline with its codes and keeps the raw body', async () => {
    const body = {
      error: {
        type: 'card_error',
        code: 'card_declined',
        decline_code: 'stolen_card',
        message: 'Your card was declined.',
        payment_intent: { ...INTENT, status: 'requires_payment_method', latest_charge: null },
      },
    };
    const stub = stubFetch(402, body);
    const p = new StripeCardProcessor({ secretKey: 'sk_test_1', publishableKey: 'pk', fetch: stub.fn });
    const call = await p.confirmIntent('pi_123', { paymentMethodId: 'pm_1', idempotencyKey: 'k1' });
    expect(call).toMatchObject({
      ok: false,
      httpStatus: 402,
      error: { type: 'card_error', code: 'card_declined', declineCode: 'stolen_card' },
      intent: { id: 'pi_123', status: 'requires_payment_method' },
      raw: JSON.stringify(body),
    });
  });

  it('reports an unreachable Stripe without a body', async () => {
    const fn = (async () => {
      throw new Error('ECONNRESET');
    }) as typeof fetch;
    const p = new StripeCardProcessor({ secretKey: 'sk_test_1', publishableKey: 'pk', fetch: fn });
    const call = await p.retrieveIntent('pi_123');
    expect(call).toMatchObject({ ok: false, raw: null, httpStatus: null, error: { type: 'network_error' } });
  });

  it('verifies webhook signatures and refuses anything else', () => {
    const p = new StripeCardProcessor({ secretKey: 'sk_test_1', publishableKey: 'pk', webhookSecret: 'whsec_abc', now: () => NOW });
    const rawBody = JSON.stringify({ id: 'evt_1', type: 'payment_intent.succeeded', data: { object: INTENT } });
    const event = p.parseWebhook({ headers: { 'stripe-signature': signStripeWebhook('whsec_abc', rawBody, NOW) }, rawBody });
    expect(event).toMatchObject({ id: 'evt_1', type: 'payment_intent.succeeded', intent: { id: 'pi_123' }, raw: rawBody });

    const forged = signStripeWebhook('whsec_other', rawBody, NOW);
    expect(() => p.parseWebhook({ headers: { 'stripe-signature': forged }, rawBody })).toThrow(WebhookSignatureError);
    const stale = signStripeWebhook('whsec_abc', rawBody, new Date(NOW.getTime() - 10 * 60 * 1000));
    expect(() => p.parseWebhook({ headers: { 'stripe-signature': stale }, rawBody })).toThrow(/tolerance/);
    expect(() => p.parseWebhook({ headers: {}, rawBody })).toThrow(/missing/);
  });
});
