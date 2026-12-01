import { randomUUID } from 'node:crypto';
import {
  WebhookSignatureError,
  type CardProcessor,
  type ConfirmIntentInput,
  type CreateIntentInput,
  type ProcessorCall,
  type ProcessorErrorDetails,
  type ProcessorEvent,
  type ProcessorIntent,
} from './processor.js';

/**
 * An in-memory stand-in for Stripe (virtual terminal, #183), for tests,
 * local development, and the e2e suite: nothing leaves the process and no
 * card is ever charged. It answers to Stripe's own test payment method ids,
 * so the same card choices work against Stripe test mode:
 *
 *  - `pm_card_visa` (or any id not listed below) succeeds;
 *  - `pm_card_chargeDeclined` is a generic decline;
 *  - `pm_card_chargeDeclinedInsufficientFunds` declines for funds;
 *  - `pm_card_chargeDeclinedFraudulent` declines as fraudulent;
 *  - `pm_card_authenticationRequired` asks for 3D Secure, which a MOTO
 *    payment should never do.
 *
 * Stripe delivers webhooks; the fake cannot, so the service plays the
 * success event itself after a fake confirm (`settle.ts`). Its webhook route
 * accepts an unsigned body only when signed with {@link FAKE_WEBHOOK_SIGNATURE}.
 */

export const FAKE_WEBHOOK_SIGNATURE = 'fake-processor';

const DECLINES: Record<string, Omit<ProcessorErrorDetails, 'type'>> = {
  pm_card_chargeDeclined: { code: 'card_declined', declineCode: 'generic_decline', message: 'Your card was declined.' },
  pm_card_chargeDeclinedInsufficientFunds: {
    code: 'card_declined',
    declineCode: 'insufficient_funds',
    message: 'Your card has insufficient funds.',
  },
  pm_card_chargeDeclinedFraudulent: {
    code: 'card_declined',
    declineCode: 'fraudulent',
    message: 'Your card was declined.',
  },
};

export class FakeCardProcessor implements CardProcessor {
  readonly mode = 'fake' as const;
  readonly publishableKey = null;
  readonly intents = new Map<string, ProcessorIntent>();
  /** make the next N calls of a kind fail as if Stripe were unreachable */
  failNext: { create?: number; confirm?: number; cancel?: number; retrieve?: number } = {};

  private unreachable(kind: keyof FakeCardProcessor['failNext']): ProcessorCall | null {
    const n = this.failNext[kind] ?? 0;
    if (n <= 0) return null;
    this.failNext[kind] = n - 1;
    return {
      ok: false,
      error: { type: 'network_error', code: null, declineCode: null, message: 'Stripe could not be reached (fake)' },
      intent: null,
      raw: null,
      httpStatus: null,
    };
  }

  private ok(intent: ProcessorIntent, httpStatus = 200): ProcessorCall {
    return { ok: true, intent: { ...intent }, raw: JSON.stringify(toJson(intent)), httpStatus };
  }

  async createIntent(input: CreateIntentInput): Promise<ProcessorCall> {
    const down = this.unreachable('create');
    if (down) return down;
    const existing = [...this.intents.values()].find((i) => i.metadata.idempotencyKey === input.idempotencyKey);
    if (existing) return this.ok(existing);
    const intent: ProcessorIntent = {
      id: `pi_fake_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
      status: 'requires_payment_method',
      amount: input.amountCents,
      currency: input.currency,
      metadata: { ...input.metadata, idempotencyKey: input.idempotencyKey },
      latestChargeId: null,
      cardholderName: null,
      lastError: null,
    };
    this.intents.set(intent.id, intent);
    return this.ok(intent);
  }

  async confirmIntent(intentId: string, input: ConfirmIntentInput): Promise<ProcessorCall> {
    const down = this.unreachable('confirm');
    if (down) return down;
    const intent = this.intents.get(intentId);
    if (!intent) return this.missing(intentId);
    if (intent.status === 'succeeded' || intent.status === 'canceled') {
      return this.error(intent, { type: 'invalid_request_error', code: 'payment_intent_unexpected_state', declineCode: null, message: `This PaymentIntent's status is ${intent.status}.` }, 400);
    }
    const decline = DECLINES[input.paymentMethodId];
    if (decline) {
      const lastError: ProcessorErrorDetails = { type: 'card_error', ...decline };
      Object.assign(intent, { status: 'requires_payment_method', lastError });
      return this.error(intent, lastError, 402);
    }
    if (input.paymentMethodId === 'pm_card_authenticationRequired') {
      Object.assign(intent, { status: 'requires_action' });
      return this.ok(intent);
    }
    Object.assign(intent, {
      status: 'succeeded',
      latestChargeId: `ch_fake_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
      cardholderName: input.cardholderName?.trim() || null,
      lastError: null,
    });
    return this.ok(intent);
  }

  async retrieveIntent(intentId: string): Promise<ProcessorCall> {
    const down = this.unreachable('retrieve');
    if (down) return down;
    const intent = this.intents.get(intentId);
    return intent ? this.ok(intent) : this.missing(intentId);
  }

  async cancelIntent(intentId: string): Promise<ProcessorCall> {
    const down = this.unreachable('cancel');
    if (down) return down;
    const intent = this.intents.get(intentId);
    if (!intent) return this.missing(intentId);
    if (intent.status === 'succeeded') {
      return this.error(intent, { type: 'invalid_request_error', code: 'payment_intent_unexpected_state', declineCode: null, message: 'You cannot cancel this PaymentIntent because it has a status of succeeded.' }, 400);
    }
    intent.status = 'canceled';
    return this.ok(intent);
  }

  parseWebhook(input: { headers: Record<string, string | string[] | undefined>; rawBody: string }): ProcessorEvent {
    if (input.headers['stripe-signature'] !== FAKE_WEBHOOK_SIGNATURE) {
      throw new WebhookSignatureError('webhook signature does not match');
    }
    const event = JSON.parse(input.rawBody) as { id: string; type: string; data: { object: { id: string } } };
    const intent = this.intents.get(event.data.object.id) ?? null;
    return { id: event.id, type: event.type, intent: intent ? { ...intent } : null, raw: input.rawBody };
  }

  /** The event Stripe would send for an intent's current state. */
  eventFor(intentId: string, type: string): { headers: Record<string, string>; rawBody: string } {
    const intent = this.intents.get(intentId);
    if (!intent) throw new Error(`no fake intent ${intentId}`);
    const rawBody = JSON.stringify({
      id: `evt_fake_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
      object: 'event',
      type,
      data: { object: toJson(intent) },
    });
    return { headers: { 'stripe-signature': FAKE_WEBHOOK_SIGNATURE }, rawBody };
  }

  private error(intent: ProcessorIntent, error: ProcessorErrorDetails, httpStatus: number): ProcessorCall {
    return {
      ok: false,
      error,
      intent: { ...intent },
      raw: JSON.stringify({
        error: {
          type: error.type,
          code: error.code,
          decline_code: error.declineCode ?? undefined,
          message: error.message,
          payment_intent: toJson(intent),
        },
      }),
      httpStatus,
    };
  }

  private missing(intentId: string): ProcessorCall {
    const error = { type: 'invalid_request_error', code: 'resource_missing', declineCode: null, message: `No such payment_intent: '${intentId}'` };
    return { ok: false, error, intent: null, raw: JSON.stringify({ error }), httpStatus: 404 };
  }
}

function toJson(i: ProcessorIntent) {
  return {
    id: i.id,
    object: 'payment_intent',
    status: i.status,
    amount: i.amount,
    currency: i.currency,
    metadata: i.metadata,
    latest_charge: i.latestChargeId
      ? { id: i.latestChargeId, object: 'charge', billing_details: { name: i.cardholderName } }
      : null,
    last_payment_error: i.lastError
      ? { type: i.lastError.type, code: i.lastError.code, decline_code: i.lastError.declineCode, message: i.lastError.message }
      : null,
  };
}
