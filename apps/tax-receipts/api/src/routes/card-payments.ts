import type { FastifyInstance, FastifyReply } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { canSeeRiding } from '../auth/abilities.js';
import { formatAddress } from '../contacts/address.js';
import { loadChargeOptions } from '../card-payments/options.js';
import { WebhookSignatureError, type CardProcessor } from '../card-payments/processor.js';
import {
  CardPaymentError,
  confirmCardPayment,
  handleCardWebhook,
  serializeCardPayment,
  startCardPayment,
} from '../card-payments/service.js';
import type { SessionUser } from '../plugins/auth.js';

/**
 * The virtual terminal's routes (#183). Taking a card payment needs
 * `charge Payment` (the `payment.charge` permission), which is separate
 * from `create Payment` (recording a cheque): charging a card is a
 * different act. A riding-scoped user can charge only for their ridings.
 *
 * `processor` is null when card payments are off (CARD_PROCESSOR=off): the
 * config route says so and every other route answers 404.
 */
export async function cardPaymentRoutes(
  app: FastifyInstance,
  opts: { processor: CardProcessor | null; now: () => Date },
): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const { processor } = opts;

  function sendError(reply: FastifyReply, err: unknown) {
    if (err instanceof CardPaymentError) return reply.code(err.statusCode).send({ error: err.message });
    throw err;
  }

  function gate(request: { user?: unknown; ability: { can(a: string, s: string): boolean } }) {
    if (!request.user) return { code: 401, error: 'authentication required' };
    if (!request.ability.can('charge', 'Payment')) return { code: 403, error: 'not permitted to take card payments' };
    if (!processor) return { code: 404, error: 'card payments are not set up here' };
    return null;
  }

  r.get('/card-payments/config', async (request, reply) => {
    if (!request.user) return reply.code(401).send({ error: 'authentication required' });
    return reply.send({
      enabled: processor !== null,
      mode: processor?.mode ?? null,
      publishableKey: processor?.publishableKey ?? null,
    });
  });

  r.route({
    method: 'GET',
    url: '/contacts/:id/card-payment-options',
    schema: { params: z.object({ id: z.string() }) },
    handler: async (request, reply) => {
      const denied = gate(request);
      if (denied) return reply.code(denied.code).send({ error: denied.error });
      const user = request.user as SessionUser;
      const contact = await app.prisma.contact.findUnique({ where: { id: request.params.id } });
      if (!contact) return reply.code(404).send({ error: `no contributor ${request.params.id}` });
      const options = await loadChargeOptions(app.prisma, { contactId: contact.id, user, now: opts.now() });
      return reply.send({
        contact: {
          id: contact.id,
          name: contact.name,
          email: contact.email,
          contributorId: contact.contributorId,
          formattedAddress: formatAddress(contact.addresses),
          mergedIntoId: contact.mergedIntoId,
        },
        ...options,
      });
    },
  });

  r.route({
    method: 'POST',
    url: '/card-payments',
    schema: {
      body: z.object({
        contactId: z.string(),
        optionKey: z.string(),
        amountCents: z.number().int().positive(),
        frequency: z.enum(['ONE_TIME', 'MONTHLY']).default('ONE_TIME'),
      }),
    },
    handler: async (request, reply) => {
      const denied = gate(request);
      if (denied) return reply.code(denied.code).send({ error: denied.error });
      const user = request.user as SessionUser;
      try {
        const { cardPayment, option } = await startCardPayment(app.prisma, processor!, {
          ...request.body,
          user,
          userId: user.id,
          ipAddress: request.ip ?? null,
          userAgent: request.headers['user-agent'] ?? null,
          now: opts.now(),
        });
        const saved = await app.prisma.cardPayment.findUniqueOrThrow({
          where: { id: cardPayment.id },
          include: { payment: true },
        });
        const body = { cardPayment: serializeCardPayment(saved), option };
        if (cardPayment.status === 'FAILED') {
          return reply.code(502).send({ error: `Stripe could not start the payment: ${cardPayment.failureMessage}`, ...body });
        }
        return reply.code(201).send(body);
      } catch (err) {
        return sendError(reply, err);
      }
    },
  });

  async function loadOwn(request: { params: { id: string }; user?: unknown }, reply: FastifyReply) {
    const user = request.user as SessionUser;
    const cp = await app.prisma.cardPayment.findUnique({
      where: { id: request.params.id },
      include: { payment: { include: { contributions: { select: { ridingNumber: true } } } } },
    });
    if (!cp) {
      await reply.code(404).send({ error: `no card payment ${request.params.id}` });
      return null;
    }
    if (cp.payment.contributions.some((c) => !canSeeRiding(user, c.ridingNumber))) {
      await reply.code(403).send({ error: 'this card payment is for a riding outside your grants' });
      return null;
    }
    return cp;
  }

  r.route({
    method: 'POST',
    url: '/card-payments/:id/confirm',
    schema: {
      params: z.object({ id: z.string() }),
      body: z.object({
        paymentMethodId: z.string().min(1).max(255),
        cardholderName: z.string().max(200).nullish(),
      }),
    },
    handler: async (request, reply) => {
      const denied = gate(request);
      if (denied) return reply.code(denied.code).send({ error: denied.error });
      const user = request.user as SessionUser;
      const cp = await loadOwn(request, reply);
      if (!cp) return reply;
      if (cp.takenByUserId !== user.id) {
        return reply.code(403).send({ error: 'only the person who started this payment can complete it' });
      }
      try {
        const result = await confirmCardPayment(app.prisma, processor!, {
          cardPaymentId: cp.id,
          paymentMethodId: request.body.paymentMethodId,
          cardholderName: request.body.cardholderName,
          actorUserId: user.id,
        });
        return reply.send({
          cardPayment: serializeCardPayment({ ...result.cardPayment, payment: cp.payment }),
          failure: result.failure,
        });
      } catch (err) {
        return sendError(reply, err);
      }
    },
  });

  r.route({
    method: 'GET',
    url: '/card-payments/:id',
    schema: { params: z.object({ id: z.string() }) },
    handler: async (request, reply) => {
      if (!request.user) return reply.code(401).send({ error: 'authentication required' });
      if (!request.ability.can('charge', 'Payment') && !request.ability.can('read', 'Payment')) {
        return reply.code(403).send({ error: 'not permitted to read card payments' });
      }
      const cp = await loadOwn(request, reply);
      if (!cp) return reply;
      return reply.send(serializeCardPayment(cp));
    },
  });

  r.route({
    method: 'GET',
    url: '/card-payments/:id/stripe-records',
    schema: { params: z.object({ id: z.string() }) },
    handler: async (request, reply) => {
      if (!request.user) return reply.code(401).send({ error: 'authentication required' });
      if (!request.ability.can('read', 'StripeRecord')) {
        return reply.code(403).send({ error: 'not permitted to read raw Stripe records' });
      }
      const records = await app.prisma.stripeRecord.findMany({
        where: { cardPaymentId: request.params.id },
        orderBy: { receivedAt: 'asc' },
      });
      return reply.send({
        data: records.map((rec) => ({ ...rec, receivedAt: rec.receivedAt.toISOString() })),
      });
    },
  });

  // ---- Stripe webhook ----------------------------------------------------
  // Unauthenticated by session: Stripe's signature is the credential. In its
  // own scope so the raw-body parser it needs (the signature is over the
  // exact bytes) applies to no other route.
  if (processor) {
    await app.register(async (scope) => {
      scope.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
        done(null, body);
      });
      scope.post('/webhooks/stripe', async (request, reply) => {
        let event;
        try {
          event = processor.parseWebhook({
            headers: request.headers,
            rawBody: typeof request.body === 'string' ? request.body : '',
          });
        } catch (err) {
          if (err instanceof WebhookSignatureError) {
            request.log.warn({ err }, 'stripe webhook refused');
            return reply.code(400).send({ error: 'invalid signature' });
          }
          throw err;
        }
        return reply.send(await handleCardWebhook(app.prisma, processor, event));
      });
    });
  }
}
