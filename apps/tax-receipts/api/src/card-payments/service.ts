import { randomUUID } from 'node:crypto';
import type { GpoMetadataDescriptive } from '@gpo/tax-receipts-core';
import { withChangeLog, type ChangeLogContext } from '../changelog/write.js';
import type { CardPayment, CardPaymentStatus, PrismaClient } from '../generated/prisma/index.js';
import { createPaymentWithContribution } from '../payments/create.js';
import { runValidationForContribution } from '../validation/run.js';
import { queuePaymentConfirmation } from './confirmation.js';
import { loadChargeOptions, type ChargeEntityOption } from './options.js';
import {
  isFraudDecline,
  type CardProcessor,
  type ProcessorCall,
  type ProcessorErrorDetails,
  type ProcessorEvent,
  type ProcessorIntent,
} from './processor.js';

/**
 * The virtual terminal (#183): staff and riding volunteers charge a donor's
 * card through Stripe without leaving the tool. Card numbers go from the
 * browser straight to Stripe; the tool only ever sees Stripe's ids.
 *
 * Lifecycle, every step change-logged under one correlation id per action:
 *
 *  1. `startCardPayment` saves a PENDING payment, a PENDING contribution,
 *     and a `card_payment` with an idempotency key, then creates the Stripe
 *     payment intent. If Stripe cannot be reached no intent exists, so the
 *     records are voided at once.
 *  2. The browser turns the card into a Stripe payment method and
 *     `confirmCardPayment` confirms the intent as a MOTO payment. A decline
 *     cancels the intent in Stripe, then voids the records and logs the
 *     decline, with the fraud and retry warnings the user is shown.
 *  3. Stripe's webhook (`handleCardWebhook`) confirms the records: the
 *     payment becomes RECEIVED and the contribution ACTIVE, and the donor is
 *     sent a payment confirmation (not a tax receipt). The webhook never
 *     creates a record.
 *  4. `sweepStuckCardPayments` cancels in Stripe, then voids, anything
 *     still pending after an hour, unless Stripe says it succeeded, in which
 *     case it is confirmed.
 *
 * Always cancel in Stripe before voiding here, so a late success cannot
 * arrive for a closed record. If one does anyway, it opens a work item.
 */

export class CardPaymentError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = 'CardPaymentError';
  }
}

/** How long an unfinished card payment may stay pending before the sweep
 *  cancels it. */
export const STUCK_AFTER_MS = 60 * 60 * 1000;

export interface RequestContext {
  userId: string;
  ipAddress: string | null;
  userAgent: string | null;
}

export interface StartCardPaymentInput extends RequestContext {
  contactId: string;
  optionKey: string;
  amountCents: number;
  frequency: 'ONE_TIME' | 'MONTHLY';
  user: { allRidings: boolean; ridingGrants: number[] };
  now: Date;
}

// ---------------------------------------------------------------------------
// Raw Stripe records
// ---------------------------------------------------------------------------

/** Stores a Stripe API response exactly as received (append-only). A call
 *  that never reached Stripe stores what happened instead, marked as such. */
export async function recordApiCall(
  prisma: PrismaClient,
  operation: string,
  call: ProcessorCall,
  ids: { cardPaymentId: string | null; stripeObjectId?: string | null },
): Promise<void> {
  await prisma.stripeRecord.create({
    data: {
      source: 'api',
      operation,
      cardPaymentId: ids.cardPaymentId,
      stripeObjectId: call.intent?.id ?? ids.stripeObjectId ?? null,
      httpStatus: call.httpStatus,
      body: call.raw ?? JSON.stringify({ unreachable: true, message: call.ok ? '' : call.error.message }),
    },
  });
}

async function callAndRecord(
  prisma: PrismaClient,
  operation: string,
  cardPaymentId: string | null,
  stripeObjectId: string | null,
  fn: () => Promise<ProcessorCall>,
): Promise<ProcessorCall> {
  const call = await fn();
  await recordApiCall(prisma, operation, call, { cardPaymentId, stripeObjectId });
  return call;
}

// ---------------------------------------------------------------------------
// 1. Start
// ---------------------------------------------------------------------------

export interface StartResult {
  cardPayment: CardPayment;
  option: ChargeEntityOption;
}

export async function startCardPayment(
  prisma: PrismaClient,
  processor: CardProcessor,
  input: StartCardPaymentInput,
): Promise<StartResult> {
  if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
    throw new CardPaymentError('the amount must be a positive whole number of cents', 422);
  }
  if (input.frequency === 'MONTHLY') {
    throw new CardPaymentError('monthly card payments are not available yet', 422);
  }
  const contact = await prisma.contact.findUnique({ where: { id: input.contactId } });
  if (!contact) throw new CardPaymentError(`no contributor ${input.contactId}`, 404);
  if (contact.mergedIntoId) {
    throw new CardPaymentError(`${contact.name} was merged into another contributor; use the surviving one`, 422);
  }

  // The entity must be one the form offered: active, registered for the
  // current period, and inside the user's ridings. The room is not checked
  // here: it is a cap in the form only (#183), and B2 catches any excess.
  const { options } = await loadChargeOptions(prisma, { contactId: contact.id, user: input.user, now: input.now });
  const option = options.find((o) => o.key === input.optionKey);
  if (!option) {
    throw new CardPaymentError('that entity is not open for card payments right now, or is outside your ridings', 422);
  }

  const descriptive: GpoMetadataDescriptive = {
    period_id: option.periodId,
    riding_number: option.ridingNumber,
    entity_kind: option.entityKind,
    leadership_contestant_id: option.leadershipContestantId,
    // every card payment lands in GPO central's Stripe account
    received_by: 'GPO',
    goods_services: false,
    non_deductible_cents: 0,
    processed_date: null,
    source_code: '',
    exception_reason: null,
    external_ref: null,
  };
  const idempotencyKey = randomUUID();

  const cardPayment = await withChangeLog(
    prisma,
    { userId: input.userId, reason: `card payment started: ${option.label}` },
    async (ctx) => {
      const { payment } = await createPaymentWithContribution(ctx, {
        source: 'VIRTUAL_TERMINAL',
        contactId: contact.id,
        amountCents: input.amountCents,
        receivedAt: input.now,
        method: 'CARD',
        state: 'PENDING',
        createdByUserId: input.userId,
        contribution: { status: 'PENDING' },
        descriptive,
      });
      const cp = await ctx.tx.cardPayment.create({
        data: {
          paymentId: payment.id,
          idempotencyKey,
          frequency: input.frequency,
          processorMode: processor.mode,
          takenByUserId: input.userId,
          ipAddress: input.ipAddress,
          userAgent: input.userAgent?.slice(0, 1000) ?? null,
        },
      });
      await ctx.log({ subjectType: 'CardPayment', subjectId: cp.id, after: cp });
      return cp;
    },
  );

  const call = await callAndRecord(prisma, 'paymentIntents.create', cardPayment.id, null, () =>
    processor.createIntent({
      amountCents: input.amountCents,
      currency: 'cad',
      idempotencyKey,
      description: `Donation: ${option.label}`,
      metadata: {
        cardPaymentId: cardPayment.id,
        paymentId: cardPayment.paymentId,
        contributorId: contact.contributorId,
      },
    }),
  );

  if (!call.ok) {
    // No Stripe payment exists, so there is nothing to cancel first.
    const voided = await voidCardPayment(prisma, cardPayment.id, {
      status: 'FAILED',
      error: call.error,
      actorUserId: input.userId,
      reason: `card payment failed: Stripe refused to create it (${call.error.message})`,
    });
    return { cardPayment: voided ?? cardPayment, option };
  }

  const updated = await withChangeLog(
    prisma,
    { userId: input.userId, reason: 'Stripe payment created' },
    async (ctx) => {
      const before = await ctx.tx.cardPayment.findUniqueOrThrow({ where: { id: cardPayment.id } });
      const after = await ctx.tx.cardPayment.update({
        where: { id: cardPayment.id },
        data: { stripePaymentIntentId: call.intent.id },
      });
      await ctx.log({ subjectType: 'CardPayment', subjectId: after.id, before, after });
      const paymentBefore = await ctx.tx.payment.findUniqueOrThrow({ where: { id: cardPayment.paymentId } });
      const payment = await ctx.tx.payment.update({
        where: { id: cardPayment.paymentId },
        data: { externalRef: call.intent.id },
      });
      await ctx.log({ subjectType: 'Payment', subjectId: payment.id, before: paymentBefore, after: payment });
      return after;
    },
  );
  return { cardPayment: updated, option };
}

// ---------------------------------------------------------------------------
// 2. Confirm (the card has been entered)
// ---------------------------------------------------------------------------

export interface ConfirmResult {
  cardPayment: CardPayment;
  /** set when the attempt was declined or failed */
  failure: (ProcessorErrorDetails & { fraud: boolean }) | null;
}

export async function confirmCardPayment(
  prisma: PrismaClient,
  processor: CardProcessor,
  input: { cardPaymentId: string; paymentMethodId: string; cardholderName?: string | null; actorUserId: string },
): Promise<ConfirmResult> {
  const cp = await prisma.cardPayment.findUnique({ where: { id: input.cardPaymentId } });
  if (!cp) throw new CardPaymentError(`no card payment ${input.cardPaymentId}`, 404);
  if (cp.status !== 'PENDING') throw new CardPaymentError(`this card payment is already ${cp.status.toLowerCase()}`, 409);
  if (!cp.stripePaymentIntentId) throw new CardPaymentError('this card payment has no Stripe payment to confirm', 409);
  const intentId = cp.stripePaymentIntentId;

  const call = await callAndRecord(prisma, 'paymentIntents.confirm', cp.id, intentId, () =>
    processor.confirmIntent(intentId, {
      paymentMethodId: input.paymentMethodId,
      idempotencyKey: `${cp.idempotencyKey}:confirm:${input.paymentMethodId}`,
      cardholderName: input.cardholderName,
    }),
  );

  if (call.ok) {
    if (call.intent.status === 'requires_action') {
      // 3D Secure asked for: nobody can complete it on a MOTO payment.
      const error: ProcessorErrorDetails = {
        type: 'card_error',
        code: 'authentication_required',
        declineCode: null,
        message:
          'Stripe asked for the cardholder to verify this payment (3D Secure), which cannot be done by phone or mail. MOTO may not be enabled on the Stripe account.',
      };
      return closeAttempt(prisma, processor, cp, 'FAILED', error, input.actorUserId);
    }
    if (call.intent.status === 'succeeded' && processor.mode === 'fake') {
      // Stripe would now send payment_intent.succeeded; the fake cannot.
      await settleFromIntent(prisma, processor, call.intent, 'fake processor (stands in for the Stripe webhook)');
    }
    return { cardPayment: await prisma.cardPayment.findUniqueOrThrow({ where: { id: cp.id } }), failure: null };
  }

  if (call.error.type === 'card_error') {
    return closeAttempt(prisma, processor, cp, 'DECLINED', call.error, input.actorUserId);
  }
  if (call.httpStatus === null || call.httpStatus >= 500) {
    // The confirm may or may not have reached Stripe. Leave it pending: the
    // webhook settles it if it went through, and the sweep otherwise.
    throw new CardPaymentError(
      `${call.error.message}. The payment stays pending and is settled automatically within the hour; do not charge the card again.`,
      502,
    );
  }
  return closeAttempt(prisma, processor, cp, 'FAILED', call.error, input.actorUserId);
}

/** Cancel in Stripe, then void here, logging the attempt and the warnings
 *  the user is about to be shown. */
async function closeAttempt(
  prisma: PrismaClient,
  processor: CardProcessor,
  cp: CardPayment,
  status: 'DECLINED' | 'FAILED',
  error: ProcessorErrorDetails,
  actorUserId: string,
): Promise<ConfirmResult> {
  // Cancel first. If Stripe cannot be reached the records are voided anyway:
  // a declined intent is back at requires_payment_method and can only be
  // charged by another confirm, which only the tool sends.
  const cancelled = await cancelInStripe(prisma, processor, cp);
  if (cancelled === 'succeeded') {
    return { cardPayment: await prisma.cardPayment.findUniqueOrThrow({ where: { id: cp.id } }), failure: null };
  }
  const fraud = isFraudDecline(error);
  const voided = await voidCardPayment(prisma, cp.id, {
    status,
    error,
    actorUserId,
    reason:
      status === 'DECLINED'
        ? `card declined: ${error.declineCode ?? error.code ?? 'no code'} (${error.message})`
        : `card payment failed: ${error.message}`,
    warnings: status === 'DECLINED' ? (fraud ? ['fraud', 'retry'] : ['retry']) : [],
  });
  return { cardPayment: voided ?? cp, failure: { ...error, fraud } };
}

/** Cancels the intent in Stripe. Returns 'succeeded' when Stripe says it
 *  had already succeeded (and confirms it here), 'cancelled' otherwise,
 *  including when there is nothing to cancel. */
async function cancelInStripe(
  prisma: PrismaClient,
  processor: CardProcessor,
  cp: CardPayment,
): Promise<'cancelled' | 'succeeded' | 'unreachable'> {
  if (!cp.stripePaymentIntentId) return 'cancelled';
  const intentId = cp.stripePaymentIntentId;
  const call = await callAndRecord(prisma, 'paymentIntents.cancel', cp.id, intentId, () => processor.cancelIntent(intentId));
  if (call.ok) return 'cancelled';
  if (call.httpStatus === null || call.httpStatus >= 500) return 'unreachable';
  // A refusal usually means it is no longer cancellable: ask what it is.
  const check = await callAndRecord(prisma, 'paymentIntents.retrieve', cp.id, intentId, () =>
    processor.retrieveIntent(intentId),
  );
  if (check.ok && check.intent.status === 'succeeded') {
    await settleFromIntent(prisma, processor, check.intent, 'found succeeded while cancelling');
    return 'succeeded';
  }
  if (check.ok && check.intent.status === 'canceled') return 'cancelled';
  return check.ok ? 'cancelled' : 'unreachable';
}

// ---------------------------------------------------------------------------
// Void
// ---------------------------------------------------------------------------

export type Warning = 'fraud' | 'retry';

const WARNING_TEXT: Record<Warning, string> = {
  fraud: 'fraud warning shown: do not share fraud details with the cardholder',
  retry: 'retry warning shown: do not keep retrying a declined card',
};

export async function voidCardPayment(
  prisma: PrismaClient,
  cardPaymentId: string,
  input: {
    status: Exclude<CardPaymentStatus, 'PENDING' | 'SUCCEEDED'>;
    error: ProcessorErrorDetails | null;
    actorUserId: string | null;
    reason: string;
    warnings?: Warning[];
  },
): Promise<CardPayment | null> {
  const current = await prisma.cardPayment.findUnique({ where: { id: cardPaymentId }, select: { status: true } });
  if (current?.status !== 'PENDING') return null;
  return withChangeLog(prisma, { userId: input.actorUserId, reason: input.reason }, async (ctx) => {
    const before = await ctx.tx.cardPayment.findUniqueOrThrow({ where: { id: cardPaymentId } });
    if (before.status !== 'PENDING') {
      await ctx.log({ subjectType: 'CardPayment', subjectId: before.id, after: { ignored: `already ${before.status}` } });
      return null;
    }
    const after = await ctx.tx.cardPayment.update({
      where: { id: cardPaymentId },
      data: {
        status: input.status,
        settledAt: new Date(),
        failureCode: input.error?.code ?? null,
        declineCode: input.error?.declineCode ?? null,
        failureMessage: input.error?.message ?? null,
      },
    });
    await ctx.log({ subjectType: 'CardPayment', subjectId: after.id, before, after });
    await setPaymentState(ctx, before.paymentId, 'VOIDED', 'VOIDED');
    // Showing a warning changes no data, so it is logged as its own event.
    for (const w of input.warnings ?? []) {
      await ctx.log({
        subjectType: 'CardPayment',
        subjectId: after.id,
        reason: WARNING_TEXT[w],
        after: { event: 'warning_shown', warning: w },
      });
    }
    return after;
  });
}

async function setPaymentState(
  ctx: ChangeLogContext,
  paymentId: string,
  paymentState: 'RECEIVED' | 'VOIDED',
  contributionStatus: 'ACTIVE' | 'VOIDED',
): Promise<string[]> {
  const paymentBefore = await ctx.tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
  const payment = await ctx.tx.payment.update({ where: { id: paymentId }, data: { state: paymentState } });
  await ctx.log({ subjectType: 'Payment', subjectId: paymentId, before: paymentBefore, after: payment });
  const pending = await ctx.tx.contribution.findMany({ where: { paymentId, status: 'PENDING' } });
  for (const c of pending) {
    const after = await ctx.tx.contribution.update({ where: { id: c.id }, data: { status: contributionStatus } });
    await ctx.log({ subjectType: 'Contribution', subjectId: c.id, before: c, after });
  }
  return pending.map((c) => c.id);
}

// ---------------------------------------------------------------------------
// 3. Settle from Stripe's word (webhook, sweep, or the fake)
// ---------------------------------------------------------------------------

async function findForIntent(prisma: PrismaClient, intent: ProcessorIntent) {
  return (
    (await prisma.cardPayment.findUnique({ where: { stripePaymentIntentId: intent.id } })) ??
    (intent.metadata.cardPaymentId
      ? await prisma.cardPayment.findUnique({ where: { id: intent.metadata.cardPaymentId } })
      : null)
  );
}

function normalizeName(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z ]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .sort()
    .join(' ');
}

/** Whether the name on the card plausibly belongs to the donor. Loose on
 *  purpose: it only decides whether a non-blocking work item opens. */
export function cardholderMatches(cardholder: string, contact: { name: string; firstName: string | null; lastName: string | null }): boolean {
  const card = normalizeName(cardholder);
  if (card === normalizeName(contact.name)) return true;
  const last = contact.lastName ? normalizeName(contact.lastName) : null;
  const words = new Set(card.split(' '));
  return last !== null && last !== '' && last.split(' ').every((w) => words.has(w));
}

export async function settleFromIntent(
  prisma: PrismaClient,
  processor: CardProcessor,
  intent: ProcessorIntent,
  via: string,
): Promise<void> {
  const cp = await findForIntent(prisma, intent);
  if (!cp) return; // not one of ours (another integration on the account)

  if (intent.status === 'succeeded') {
    // Webhook payloads carry the charge id only; fetch the name on the card.
    let detailed = intent;
    if (detailed.cardholderName === null) {
      const call = await callAndRecord(prisma, 'paymentIntents.retrieve', cp.id, intent.id, () =>
        processor.retrieveIntent(intent.id),
      );
      if (call.ok) detailed = call.intent;
    }
    await confirmSucceeded(prisma, cp.id, detailed, via);
    return;
  }

  if (intent.status === 'canceled' || (intent.status === 'requires_payment_method' && intent.lastError)) {
    const fresh = await prisma.cardPayment.findUniqueOrThrow({ where: { id: cp.id } });
    if (fresh.status !== 'PENDING') return;
    if (intent.status !== 'canceled') {
      const outcome = await cancelInStripe(prisma, processor, fresh);
      if (outcome !== 'cancelled') return;
    }
    await voidCardPayment(prisma, cp.id, {
      status: intent.lastError?.type === 'card_error' ? 'DECLINED' : 'ABANDONED',
      error: intent.lastError,
      actorUserId: null,
      reason: `card payment voided (${via}): Stripe reports it ${intent.status === 'canceled' ? 'cancelled' : 'failed'}`,
    });
  }
}

async function confirmSucceeded(prisma: PrismaClient, cardPaymentId: string, intent: ProcessorIntent, via: string) {
  const current = await prisma.cardPayment.findUnique({ where: { id: cardPaymentId }, select: { status: true } });
  if (current?.status === 'SUCCEEDED') return; // a redelivery: nothing to do
  if (current?.status !== 'PENDING') {
    const open = await prisma.workItem.findFirst({
      where: { kind: 'PAYMENT', subjectType: 'CardPayment', subjectId: cardPaymentId, ruleRef: 'CARD_LATE_SUCCESS' },
    });
    if (open) return;
  }
  const activated = await withChangeLog(
    prisma,
    { userId: null, reason: `card payment confirmed by Stripe (${via})` },
    async (ctx) => {
      const before = await ctx.tx.cardPayment.findUniqueOrThrow({
        where: { id: cardPaymentId },
        include: { payment: { include: { contact: true } } },
      });
      const { payment, ...beforeRow } = before;
      if (before.status === 'SUCCEEDED') {
        await ctx.log({ subjectType: 'CardPayment', subjectId: before.id, after: { ignored: 'already confirmed' } });
        return null;
      }
      if (before.status !== 'PENDING') {
        // Stripe charged a payment already voided here. Should not happen
        // (cancel comes before void), but if it does, someone must refund.
        const item = await ctx.tx.workItem.create({
          data: {
            kind: 'PAYMENT',
            subjectType: 'CardPayment',
            subjectId: before.id,
            contactId: payment.contactId,
            ruleRef: 'CARD_LATE_SUCCESS',
          },
        });
        await ctx.log({
          subjectType: 'WorkItem',
          subjectId: item.id,
          after: item,
          reason: `Stripe charged ${intent.id} after the tool had ${before.status.toLowerCase()} it; refund in Stripe or re-enter it`,
        });
        return null;
      }
      const cardholderName = intent.cardholderName;
      const mismatch = cardholderName !== null && !cardholderMatches(cardholderName, payment.contact);
      const after = await ctx.tx.cardPayment.update({
        where: { id: cardPaymentId },
        data: {
          status: 'SUCCEEDED',
          settledAt: new Date(),
          stripeChargeId: intent.latestChargeId,
          cardholderName,
          cardholderMismatch: mismatch,
        },
      });
      await ctx.log({ subjectType: 'CardPayment', subjectId: after.id, before: beforeRow, after });
      const contributionIds = await setPaymentState(ctx, before.paymentId, 'RECEIVED', 'ACTIVE');
      if (mismatch) {
        const item = await ctx.tx.workItem.create({
          data: {
            kind: 'PAYMENT',
            subjectType: 'CardPayment',
            subjectId: after.id,
            contactId: payment.contactId,
            ruleRef: 'CARD_NAME',
          },
        });
        await ctx.log({
          subjectType: 'WorkItem',
          subjectId: item.id,
          after: item,
          reason: `name on the card (${cardholderName}) differs from the donor (${payment.contact.name})`,
        });
      }
      await queuePaymentConfirmation(ctx, { cardPaymentId: after.id });
      return contributionIds;
    },
  );
  // A confirmed contribution is validated like any other (B2 catches an
  // over-contribution here).
  for (const id of activated ?? []) await runValidationForContribution(prisma, id);
}

// ---------------------------------------------------------------------------
// Webhook
// ---------------------------------------------------------------------------

const HANDLED_EVENTS = new Set(['payment_intent.succeeded', 'payment_intent.payment_failed', 'payment_intent.canceled']);

/** Stores the event exactly as received, then settles from it. Safe to
 *  repeat: Stripe redelivers, and settling is idempotent. */
export async function handleCardWebhook(
  prisma: PrismaClient,
  processor: CardProcessor,
  event: ProcessorEvent,
): Promise<{ handled: boolean }> {
  const cp = event.intent ? await findForIntent(prisma, event.intent) : null;
  try {
    await prisma.stripeRecord.create({
      data: {
        source: 'webhook',
        operation: event.type,
        stripeEventId: event.id || null,
        stripeObjectId: event.intent?.id ?? null,
        cardPaymentId: cp?.id ?? null,
        body: event.raw,
      },
    });
  } catch (err) {
    // a redelivery of an event already stored: keep the first copy
    if (!(err as { code?: string }).code?.startsWith('P2002')) throw err;
  }
  if (!HANDLED_EVENTS.has(event.type) || !event.intent) return { handled: false };
  await settleFromIntent(prisma, processor, event.intent, `webhook ${event.type}`);
  return { handled: true };
}

// ---------------------------------------------------------------------------
// 4. Stuck payments
// ---------------------------------------------------------------------------

export interface SweepResult {
  checked: number;
  confirmed: number;
  voided: number;
  unreachable: number;
}

export async function sweepStuckCardPayments(
  prisma: PrismaClient,
  processor: CardProcessor,
  now: Date = new Date(),
): Promise<SweepResult> {
  const stuck = await prisma.cardPayment.findMany({
    where: { status: 'PENDING', createdAt: { lt: new Date(now.getTime() - STUCK_AFTER_MS) } },
    orderBy: { createdAt: 'asc' },
    take: 100,
  });
  const result: SweepResult = { checked: stuck.length, confirmed: 0, voided: 0, unreachable: 0 };
  for (const cp of stuck) {
    if (!cp.stripePaymentIntentId) {
      await voidCardPayment(prisma, cp.id, {
        status: 'FAILED',
        error: null,
        actorUserId: null,
        reason: 'card payment voided by the stuck-payment sweep: no Stripe payment was ever created',
      });
      result.voided += 1;
      continue;
    }
    const intentId = cp.stripePaymentIntentId;
    const check = await callAndRecord(prisma, 'paymentIntents.retrieve', cp.id, intentId, () =>
      processor.retrieveIntent(intentId),
    );
    if (!check.ok) {
      result.unreachable += 1;
      continue;
    }
    if (check.intent.status === 'succeeded') {
      await settleFromIntent(prisma, processor, check.intent, 'stuck-payment sweep');
      result.confirmed += 1;
      continue;
    }
    const outcome = check.intent.status === 'canceled' ? 'cancelled' : await cancelInStripe(prisma, processor, cp);
    if (outcome === 'succeeded') {
      result.confirmed += 1;
    } else if (outcome === 'unreachable') {
      result.unreachable += 1;
    } else {
      await voidCardPayment(prisma, cp.id, {
        status: 'ABANDONED',
        error: check.intent.lastError,
        actorUserId: null,
        reason: 'card payment abandoned: the card was not completed within an hour, so it was cancelled in Stripe',
      });
      result.voided += 1;
    }
  }
  return result;
}

/** Runs the sweep on an interval (server.ts), like the email dispatcher. */
export function startStuckPaymentSweeper(
  deps: { prisma: PrismaClient; processor: CardProcessor; log: { error(obj: unknown, msg: string): void } },
  intervalMs = 5 * 60 * 1000,
): { stop(): void } {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    sweepStuckCardPayments(deps.prisma, deps.processor)
      .catch((err: unknown) => deps.log.error({ err }, 'stuck card payment sweep failed'))
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export function serializeCardPayment(
  cp: CardPayment & { payment?: { amountCents: number; contactId: string } | null },
) {
  return {
    id: cp.id,
    paymentId: cp.paymentId,
    status: cp.status,
    frequency: cp.frequency,
    processorMode: cp.processorMode,
    stripePaymentIntentId: cp.stripePaymentIntentId,
    stripeChargeId: cp.stripeChargeId,
    cardholderName: cp.cardholderName,
    cardholderMismatch: cp.cardholderMismatch,
    failureCode: cp.failureCode,
    declineCode: cp.declineCode,
    failureMessage: cp.failureMessage,
    fraud: cp.declineCode !== null && isFraudDecline({ declineCode: cp.declineCode }),
    amountCents: cp.payment?.amountCents ?? null,
    createdAt: cp.createdAt.toISOString(),
    settledAt: cp.settledAt?.toISOString() ?? null,
  };
}

