import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  errorFromStripeJson,
  intentFromStripeJson,
  WebhookSignatureError,
  type CardProcessor,
  type ConfirmIntentInput,
  type CreateIntentInput,
  type ProcessorCall,
  type ProcessorEvent,
  type ProcessorMode,
} from './processor.js';

/**
 * Stripe over its REST API (virtual terminal, #183). A few form-encoded
 * calls with `fetch`, rather than the SDK, so each response body can be
 * stored byte for byte as Stripe sent it.
 *
 * Every payment is a mail-order/telephone-order (MOTO) payment: the donor is
 * not present to complete a 3D Secure check, so the intent is confirmed
 * server-side with `payment_method_options[card][moto]=true`. Stripe accepts
 * that flag only on accounts where it has enabled MOTO, which GPO has to
 * request from Stripe before going live.
 */

/** Pinned so a dashboard upgrade cannot change the shapes the tool reads. */
export const STRIPE_API_VERSION = '2024-06-20';

/** Stripe's default webhook tolerance. */
const WEBHOOK_TOLERANCE_SECONDS = 300;

export interface StripeProcessorOptions {
  secretKey: string;
  publishableKey: string;
  webhookSecret?: string;
  apiBase?: string;
  fetch?: typeof fetch;
  now?: () => Date;
}

type Params = Record<string, unknown>;

/** Stripe's bracketed form encoding: `metadata[k]=v`, `expand[]=x`. */
export function formEncode(params: Params, prefix = ''): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) {
      for (const item of v) out.push(`${encodeURIComponent(`${key}[]`)}=${encodeURIComponent(String(item))}`);
    } else if (typeof v === 'object') {
      out.push(...formEncode(v as Params, key));
    } else {
      out.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
    }
  }
  return out;
}

export class StripeCardProcessor implements CardProcessor {
  readonly mode: ProcessorMode;
  readonly publishableKey: string;
  private readonly apiBase: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;

  constructor(private readonly opts: StripeProcessorOptions) {
    this.mode = opts.secretKey.startsWith('sk_live_') || opts.secretKey.startsWith('rk_live_') ? 'live' : 'test';
    this.publishableKey = opts.publishableKey;
    this.apiBase = opts.apiBase ?? 'https://api.stripe.com';
    this.fetchImpl = opts.fetch ?? fetch;
    this.now = opts.now ?? (() => new Date());
  }

  private async call(
    method: 'GET' | 'POST',
    path: string,
    params: Params,
    idempotencyKey?: string,
  ): Promise<ProcessorCall> {
    const body = formEncode(params).join('&');
    const url = method === 'GET' && body ? `${this.apiBase}${path}?${body}` : `${this.apiBase}${path}`;
    let res: Response;
    let raw: string;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${this.opts.secretKey}`,
          'Stripe-Version': STRIPE_API_VERSION,
          ...(method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        },
        ...(method === 'POST' ? { body } : {}),
        signal: AbortSignal.timeout(30_000),
      });
      raw = await res.text();
    } catch (err) {
      return {
        ok: false,
        error: {
          type: 'network_error',
          code: null,
          declineCode: null,
          message: `Stripe could not be reached: ${err instanceof Error ? err.message : String(err)}`,
        },
        intent: null,
        raw: null,
        httpStatus: null,
      };
    }
    let json: Record<string, unknown> | null = null;
    try {
      json = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      json = null;
    }
    if (res.ok) {
      const intent = intentFromStripeJson(json);
      if (intent) return { ok: true, intent, raw, httpStatus: res.status };
      return {
        ok: false,
        error: { type: 'api_error', code: null, declineCode: null, message: 'Stripe returned an unexpected body' },
        intent: null,
        raw,
        httpStatus: res.status,
      };
    }
    const errJson = (json?.error ?? {}) as Record<string, unknown>;
    return {
      ok: false,
      error: errorFromStripeJson(errJson),
      intent: intentFromStripeJson(errJson.payment_intent),
      raw,
      httpStatus: res.status,
    };
  }

  createIntent(input: CreateIntentInput): Promise<ProcessorCall> {
    return this.call(
      'POST',
      '/v1/payment_intents',
      {
        amount: input.amountCents,
        currency: input.currency,
        description: input.description,
        metadata: input.metadata,
        payment_method_types: ['card'],
        capture_method: 'automatic',
        confirmation_method: 'manual',
      },
      input.idempotencyKey,
    );
  }

  confirmIntent(intentId: string, input: ConfirmIntentInput): Promise<ProcessorCall> {
    return this.call(
      'POST',
      `/v1/payment_intents/${encodeURIComponent(intentId)}/confirm`,
      {
        payment_method: input.paymentMethodId,
        payment_method_options: { card: { moto: true } },
        expand: ['latest_charge'],
      },
      input.idempotencyKey,
    );
  }

  retrieveIntent(intentId: string): Promise<ProcessorCall> {
    return this.call('GET', `/v1/payment_intents/${encodeURIComponent(intentId)}`, { expand: ['latest_charge'] });
  }

  cancelIntent(intentId: string): Promise<ProcessorCall> {
    return this.call('POST', `/v1/payment_intents/${encodeURIComponent(intentId)}/cancel`, {
      cancellation_reason: 'abandoned',
    });
  }

  parseWebhook(input: { headers: Record<string, string | string[] | undefined>; rawBody: string }): ProcessorEvent {
    if (!this.opts.webhookSecret) throw new WebhookSignatureError('no Stripe webhook secret configured');
    const header = input.headers['stripe-signature'];
    const sig = Array.isArray(header) ? header[0] : header;
    if (!sig) throw new WebhookSignatureError('missing Stripe-Signature header');
    let timestamp: string | undefined;
    const signatures: string[] = [];
    for (const part of sig.split(',')) {
      const [k, v] = part.split('=', 2);
      if (k === 't') timestamp = v;
      else if (k === 'v1' && v) signatures.push(v);
    }
    if (!timestamp || signatures.length === 0) throw new WebhookSignatureError('malformed Stripe-Signature header');
    const age = Math.abs(this.now().getTime() / 1000 - Number(timestamp));
    if (!Number.isFinite(age) || age > WEBHOOK_TOLERANCE_SECONDS) {
      throw new WebhookSignatureError('webhook timestamp outside tolerance');
    }
    const expected = createHmac('sha256', this.opts.webhookSecret).update(`${timestamp}.${input.rawBody}`).digest();
    const matches = signatures.some((s) => {
      const given = Buffer.from(s, 'hex');
      return given.length === expected.length && timingSafeEqual(given, expected);
    });
    if (!matches) throw new WebhookSignatureError('webhook signature does not match');

    let event: Record<string, unknown>;
    try {
      event = JSON.parse(input.rawBody) as Record<string, unknown>;
    } catch {
      throw new WebhookSignatureError('webhook body is not JSON');
    }
    const data = (event.data ?? {}) as Record<string, unknown>;
    return {
      id: String(event.id ?? ''),
      type: String(event.type ?? ''),
      intent: intentFromStripeJson(data.object),
      raw: input.rawBody,
    };
  }
}

/** Signs a webhook body the way Stripe does (tests and local tooling). */
export function signStripeWebhook(secret: string, rawBody: string, at: Date = new Date()): string {
  const t = Math.floor(at.getTime() / 1000);
  const v1 = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}
