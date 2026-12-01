/**
 * The card processor boundary (virtual terminal, #183). Everything else in
 * `card-payments/` talks to Stripe through this interface, so tests and
 * local development run against {@link FakeCardProcessor} with no network,
 * the same way email runs against the dev provider.
 *
 * Every call returns the raw body Stripe sent alongside the parsed object,
 * because each response is stored exactly as received (`stripe_record`).
 */

/** The parts of a Stripe PaymentIntent the tool reads. */
export interface ProcessorIntent {
  id: string;
  status:
    | 'requires_payment_method'
    | 'requires_confirmation'
    | 'requires_action'
    | 'processing'
    | 'requires_capture'
    | 'canceled'
    | 'succeeded';
  amount: number;
  currency: string;
  metadata: Record<string, string>;
  /** the charge id, once there is one */
  latestChargeId: string | null;
  /** `billing_details.name` on the charge or payment method, when expanded */
  cardholderName: string | null;
  lastError: ProcessorErrorDetails | null;
}

/** Stripe's error details, as shown to the user on a decline. */
export interface ProcessorErrorDetails {
  /** Stripe's error `type`, e.g. "card_error", "api_error" */
  type: string;
  code: string | null;
  declineCode: string | null;
  message: string;
}

export type ProcessorCall =
  | { ok: true; intent: ProcessorIntent; raw: string; httpStatus: number }
  | {
      ok: false;
      error: ProcessorErrorDetails;
      /** the intent as Stripe returned it with the error, when it did */
      intent: ProcessorIntent | null;
      /** null when Stripe could not be reached at all */
      raw: string | null;
      httpStatus: number | null;
    };

export interface CreateIntentInput {
  amountCents: number;
  currency: string;
  idempotencyKey: string;
  description: string;
  metadata: Record<string, string>;
}

export interface ConfirmIntentInput {
  paymentMethodId: string;
  idempotencyKey: string;
  /** what the user typed as the name on the card; only the fake uses it
   *  (with Stripe it travels on the payment method's billing details) */
  cardholderName?: string | null;
}

/** A verified webhook event. */
export interface ProcessorEvent {
  id: string;
  type: string;
  /** the intent the event is about, for payment_intent.* events */
  intent: ProcessorIntent | null;
  raw: string;
}

export class WebhookSignatureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebhookSignatureError';
  }
}

export type ProcessorMode = 'live' | 'test' | 'fake';

export interface CardProcessor {
  readonly mode: ProcessorMode;
  /** for Stripe.js in the browser; null for the fake */
  readonly publishableKey: string | null;
  createIntent(input: CreateIntentInput): Promise<ProcessorCall>;
  /** confirms server-side as a MOTO payment */
  confirmIntent(intentId: string, input: ConfirmIntentInput): Promise<ProcessorCall>;
  retrieveIntent(intentId: string): Promise<ProcessorCall>;
  cancelIntent(intentId: string): Promise<ProcessorCall>;
  /** verifies the signature and parses one webhook delivery; throws
   *  {@link WebhookSignatureError} when it does not verify */
  parseWebhook(input: { headers: Record<string, string | string[] | undefined>; rawBody: string }): ProcessorEvent;
}

/** Decline codes that point at fraud. The user sees the full details, with a
 *  warning not to share them with the cardholder. */
export const FRAUD_DECLINE_CODES: ReadonlySet<string> = new Set([
  'fraudulent',
  'lost_card',
  'stolen_card',
  'pickup_card',
  'restricted_card',
  'merchant_blacklist',
  'security_violation',
]);

export function isFraudDecline(details: Pick<ProcessorErrorDetails, 'declineCode'>): boolean {
  return details.declineCode !== null && FRAUD_DECLINE_CODES.has(details.declineCode);
}

/** Reads the fields the tool needs from a Stripe PaymentIntent JSON object. */
export function intentFromStripeJson(obj: unknown): ProcessorIntent | null {
  if (!obj || typeof obj !== 'object') return null;
  const o = obj as Record<string, unknown>;
  if (o.object !== 'payment_intent' || typeof o.id !== 'string') return null;
  const charge = o.latest_charge;
  let latestChargeId: string | null = null;
  let cardholderName: string | null = null;
  if (typeof charge === 'string') latestChargeId = charge;
  else if (charge && typeof charge === 'object') {
    const c = charge as Record<string, unknown>;
    latestChargeId = typeof c.id === 'string' ? c.id : null;
    cardholderName = nameFrom(c.billing_details);
  }
  if (cardholderName === null && o.payment_method && typeof o.payment_method === 'object') {
    cardholderName = nameFrom((o.payment_method as Record<string, unknown>).billing_details);
  }
  const err = o.last_payment_error as Record<string, unknown> | null | undefined;
  const metadata: Record<string, string> = {};
  if (o.metadata && typeof o.metadata === 'object') {
    for (const [k, v] of Object.entries(o.metadata as Record<string, unknown>)) {
      if (typeof v === 'string') metadata[k] = v;
    }
  }
  return {
    id: o.id,
    status: o.status as ProcessorIntent['status'],
    amount: Number(o.amount ?? 0),
    currency: String(o.currency ?? 'cad'),
    metadata,
    latestChargeId,
    cardholderName,
    lastError: err ? errorFromStripeJson(err) : null,
  };
}

export function errorFromStripeJson(err: Record<string, unknown>): ProcessorErrorDetails {
  return {
    type: typeof err.type === 'string' ? err.type : 'api_error',
    code: typeof err.code === 'string' ? err.code : null,
    declineCode: typeof err.decline_code === 'string' ? err.decline_code : null,
    message: typeof err.message === 'string' ? err.message : 'Stripe returned an error',
  };
}

function nameFrom(billing: unknown): string | null {
  if (!billing || typeof billing !== 'object') return null;
  const name = (billing as Record<string, unknown>).name;
  return typeof name === 'string' && name.trim() !== '' ? name.trim() : null;
}
