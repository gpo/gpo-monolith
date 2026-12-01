import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ReceiptDelivery } from '@gpo/tax-receipts-core';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { cancelReceipt, previewReceiptCorrection, reissueReceipt } from '../corrections/cancel.js';
import { findCancelledCopy, queueCancellationNoticeEmail } from '../corrections/cancellation-notice.js';
import {
  CANCELLATION_REASONS,
  findLatestCancellationNotice,
  generateCancellationNotice,
  listCancellationNotices,
  loadNoticeFacts,
} from '../corrections/notice-of-cancellation.js';
import { getReceiptSettings } from '../receipts/settings.js';
import { recordForeignReceipt } from '../receipts/foreign.js';
import { issueCombinedReceipt, issueReceipt } from '../receipts/issue.js';
import type { SessionUser } from '../plugins/auth.js';

/**
 * Individual receipt issuance (ticket 3.1). `issue` is CASL-gated to the
 * party CFO and their CFO designates (compliance.md, s. 25.1(6)) —
 * everyone else, including sysadmin, gets 403 here on purpose (sysadmin's
 * `manage: all` is for config, not for acting as the CFO).
 *
 * `POST /receipts` issues one combined receipt for several of a donor's
 * contributions (EO evaluation rows 43 and 46) and is gated on `issue` like
 * any other new receipt. A contribution is never added to a receipt already
 * issued: its PDF would no longer match it, so the way to grow a receipt is
 * to cancel it and issue a combined one. `cancel`/`reissue` (ticket 3.10,
 * corrections.md actions 1/2) are gated on `correct`: they act on existing
 * money rather than originating a new receipt.
 *
 * A cancelled receipt has two documents (EO evaluation row 62, #187): its
 * stamped CANCELLED copy (`GET /receipts/:id/cancelled-copy`) and its Notice
 * of Cancellation (`GET /receipts/:id/cancellation-notice`), both readable
 * like the receipt PDF. Generating the notice and emailing it to the donor
 * are gated on `correct`, the same function that cancelled the receipt.
 */
export async function receiptRoutes(
  app: FastifyInstance,
  opts: { storageDir: string },
): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();

  const IssueReceiptBody = z.object({
    reason: z.string().min(3),
    amountCents: z.number().int().positive().optional(),
    delivery: ReceiptDelivery.optional(),
  });

  r.route({
    method: 'POST',
    url: '/contributions/:id/receipts',
    schema: {
      params: z.object({ id: z.string() }),
      body: IssueReceiptBody,
    },
    handler: async (request, reply) => {
      const user = request.user as SessionUser | undefined;
      if (!user) return reply.code(401).send({ error: 'authentication required' });
      if (!request.ability.can('issue', 'Receipt')) {
        return reply.code(403).send({ error: 'not permitted to issue receipts' });
      }

      const result = await issueReceipt(
        { prisma: app.prisma, storageDir: opts.storageDir },
        {
          contributionId: request.params.id,
          actorUserId: user.id,
          reason: request.body.reason,
          amountCents: request.body.amountCents,
          delivery: request.body.delivery,
        },
      );
      return reply.code(201).send(result);
    },
  });

  const RecordForeignReceiptBody = z.object({
    reason: z.string().min(3),
    receiptNumber: z.string().min(1),
    amountCents: z.number().int().positive().optional(),
    issueDate: z.coerce.date().optional(),
    delivery: ReceiptDelivery.optional(),
  });

  r.route({
    method: 'POST',
    url: '/contributions/:id/receipts/foreign',
    schema: {
      params: z.object({ id: z.string() }),
      body: RecordForeignReceiptBody,
    },
    handler: async (request, reply) => {
      const user = request.user as SessionUser | undefined;
      if (!user) return reply.code(401).send({ error: 'authentication required' });
      if (!request.ability.can('issue', 'Receipt')) {
        return reply.code(403).send({ error: 'not permitted to issue receipts' });
      }

      const result = await recordForeignReceipt(
        { prisma: app.prisma },
        {
          contributionId: request.params.id,
          actorUserId: user.id,
          reason: request.body.reason,
          receiptNumber: request.body.receiptNumber,
          amountCents: request.body.amountCents,
          issueDate: request.body.issueDate,
          delivery: request.body.delivery,
        },
      );
      return reply.code(201).send(result);
    },
  });

  const IssueCombinedReceiptBody = z.object({
    contributionIds: z.array(z.string()).min(2),
    reason: z.string().min(3),
    delivery: ReceiptDelivery.optional(),
  });

  r.route({
    method: 'POST',
    url: '/receipts',
    schema: { body: IssueCombinedReceiptBody },
    handler: async (request, reply) => {
      const user = request.user as SessionUser | undefined;
      if (!user) return reply.code(401).send({ error: 'authentication required' });
      if (!request.ability.can('issue', 'Receipt')) {
        return reply.code(403).send({ error: 'not permitted to issue receipts' });
      }

      const result = await issueCombinedReceipt(
        { prisma: app.prisma, storageDir: opts.storageDir },
        {
          contributionIds: request.body.contributionIds,
          actorUserId: user.id,
          reason: request.body.reason,
          delivery: request.body.delivery,
        },
      );
      return reply.code(201).send(result);
    },
  });

  r.route({
    method: 'GET',
    url: '/receipts/:id/correction-preview',
    schema: { params: z.object({ id: z.string() }) },
    handler: async (request, reply) => {
      const user = request.user as SessionUser | undefined;
      if (!user) return reply.code(401).send({ error: 'authentication required' });
      if (!request.ability.can('read', 'Receipt')) {
        return reply.code(403).send({ error: 'not permitted to read receipts' });
      }

      const result = await previewReceiptCorrection(app.prisma, request.params.id);
      return reply.send(result);
    },
  });

  const CancelReceiptBody = z.object({ reason: z.string().min(3) });

  r.route({
    method: 'POST',
    url: '/receipts/:id/cancel',
    schema: { params: z.object({ id: z.string() }), body: CancelReceiptBody },
    handler: async (request, reply) => {
      const user = request.user as SessionUser | undefined;
      if (!user) return reply.code(401).send({ error: 'authentication required' });
      if (!request.ability.can('correct', 'Receipt')) {
        return reply.code(403).send({ error: 'not permitted to correct receipts' });
      }

      const result = await cancelReceipt(
        { prisma: app.prisma, storageDir: opts.storageDir },
        { receiptId: request.params.id, actorUserId: user.id, reason: request.body.reason },
      );
      return reply.code(200).send(result);
    },
  });

  const ReissueReceiptBody = z.object({
    reason: z.string().min(3),
    delivery: ReceiptDelivery.optional(),
  });

  r.route({
    method: 'POST',
    url: '/receipts/:id/reissue',
    schema: { params: z.object({ id: z.string() }), body: ReissueReceiptBody },
    handler: async (request, reply) => {
      const user = request.user as SessionUser | undefined;
      if (!user) return reply.code(401).send({ error: 'authentication required' });
      if (!request.ability.can('correct', 'Receipt')) {
        return reply.code(403).send({ error: 'not permitted to correct receipts' });
      }

      const result = await reissueReceipt(
        { prisma: app.prisma, storageDir: opts.storageDir },
        {
          receiptId: request.params.id,
          actorUserId: user.id,
          reason: request.body.reason,
          delivery: request.body.delivery,
        },
      );
      return reply.code(201).send(result);
    },
  });

  r.route({
    method: 'GET',
    url: '/receipts/:id/pdf',
    schema: { params: z.object({ id: z.string() }) },
    handler: async (request, reply) => {
      const user = request.user as SessionUser | undefined;
      if (!user) return reply.code(401).send({ error: 'authentication required' });
      if (!request.ability.can('read', 'Receipt')) {
        return reply.code(403).send({ error: 'not permitted to read receipts' });
      }

      const receipt = await app.prisma.receipt.findUnique({
        where: { id: request.params.id },
        include: { pdfArtifact: true },
      });
      if (!receipt?.pdfArtifact) return reply.code(404).send({ error: 'not found' });

      const bytes = await readFile(path.join(opts.storageDir, receipt.pdfArtifact.uri));
      return reply
        .header('content-type', 'application/pdf')
        .header('content-disposition', `inline; filename="${receipt.receiptNumber}.pdf"`)
        .send(bytes);
    },
  });

  async function sendPdf(reply: import('fastify').FastifyReply, uri: string, filename: string) {
    const bytes = await readFile(path.join(opts.storageDir, uri));
    return reply
      .header('content-type', 'application/pdf')
      .header('content-disposition', `inline; filename="${filename}"`)
      .send(bytes);
  }

  r.route({
    method: 'GET',
    url: '/receipts/:id/cancelled-copy',
    schema: { params: z.object({ id: z.string() }) },
    handler: async (request, reply) => {
      if (!request.user) return reply.code(401).send({ error: 'authentication required' });
      if (!request.ability.can('read', 'Receipt')) {
        return reply.code(403).send({ error: 'not permitted to read receipts' });
      }
      const receipt = await app.prisma.receipt.findUnique({ where: { id: request.params.id } });
      const copy = receipt ? await findCancelledCopy(app.prisma, receipt.id) : null;
      if (!receipt || !copy?.artifact) return reply.code(404).send({ error: 'not found' });
      return sendPdf(reply, copy.artifact.uri, `${receipt.receiptNumber}-cancelled.pdf`);
    },
  });

  r.route({
    method: 'GET',
    url: '/receipts/:id/cancellation-notice',
    schema: { params: z.object({ id: z.string() }) },
    handler: async (request, reply) => {
      if (!request.user) return reply.code(401).send({ error: 'authentication required' });
      if (!request.ability.can('read', 'Receipt')) {
        return reply.code(403).send({ error: 'not permitted to read receipts' });
      }
      const receipt = await app.prisma.receipt.findUnique({ where: { id: request.params.id } });
      const notice = receipt ? await findLatestCancellationNotice(app.prisma, receipt.id) : null;
      if (!receipt || !notice) return reply.code(404).send({ error: 'not found' });
      return sendPdf(reply, notice.artifact.uri, `${receipt.receiptNumber}-notice-of-cancellation.pdf`);
    },
  });

  /** What the notice will carry: Cedar's facts from the receipt, the party
   *  CFO who signs it, and the notices already recorded. */
  r.route({
    method: 'GET',
    url: '/receipts/:id/cancellation-notice/draft',
    schema: { params: z.object({ id: z.string() }) },
    handler: async (request, reply) => {
      if (!request.user) return reply.code(401).send({ error: 'authentication required' });
      if (!request.ability.can('read', 'Receipt')) {
        return reply.code(403).send({ error: 'not permitted to read receipts' });
      }
      const facts = await loadNoticeFacts(app.prisma, request.params.id);
      const settings = await getReceiptSettings(app.prisma);
      const notices = await listCancellationNotices(app.prisma, facts.receiptId);
      return reply.send({
        facts: {
          ...facts,
          acceptedFrom: facts.acceptedFrom.toISOString(),
          acceptedThrough: facts.acceptedThrough.toISOString(),
          issueDate: facts.issueDate.toISOString(),
        },
        signatory: { name: settings.partyCfoName, phone: settings.partyCfoPhone },
        notices: notices.map((n) => ({
          id: n.id,
          reasonCategory: n.reasonCategory,
          explanation: n.explanation,
          refundChequeEnclosed: n.refundChequeEnclosed,
          replacementReceiptEnclosed: n.replacementReceiptEnclosed,
          replacementReceiptNumber: n.replacementReceiptNumber,
          signedByName: n.signedByName,
          signedOn: n.signedOn.toISOString(),
          createdAt: n.createdAt.toISOString(),
        })),
      });
    },
  });

  r.route({
    method: 'POST',
    url: '/receipts/:id/cancellation-notice',
    schema: {
      params: z.object({ id: z.string() }),
      body: z.object({
        reasonCategory: z.enum(CANCELLATION_REASONS),
        explanation: z.string().trim().min(1).max(2000),
        refundChequeEnclosed: z.boolean(),
        replacementReceiptEnclosed: z.boolean(),
        reason: z.string().trim().min(3),
      }),
    },
    handler: async (request, reply) => {
      const user = request.user as SessionUser | undefined;
      if (!user) return reply.code(401).send({ error: 'authentication required' });
      if (!request.ability.can('correct', 'Receipt')) {
        return reply.code(403).send({ error: 'not permitted to correct receipts' });
      }
      const notice = await generateCancellationNotice(
        { prisma: app.prisma, storageDir: opts.storageDir },
        { receiptId: request.params.id, actorUserId: user.id, ...request.body },
      );
      return reply.code(201).send({ id: notice.id, receiptId: notice.receiptId });
    },
  });

  const EmailCancellationNoticeBody = z.object({
    reason: z.string().min(3),
    subject: z.string().trim().min(1),
    body: z.string().trim().min(1),
  });

  r.route({
    method: 'POST',
    url: '/receipts/:id/cancellation-notice/email',
    schema: { params: z.object({ id: z.string() }), body: EmailCancellationNoticeBody },
    handler: async (request, reply) => {
      const user = request.user as SessionUser | undefined;
      if (!user) return reply.code(401).send({ error: 'authentication required' });
      if (!request.ability.can('correct', 'Receipt')) {
        return reply.code(403).send({ error: 'not permitted to correct receipts' });
      }

      const result = await queueCancellationNoticeEmail(app.prisma, {
        receiptId: request.params.id,
        actorUserId: user.id,
        reason: request.body.reason,
        subject: request.body.subject,
        body: request.body.body,
      });
      return reply.code(202).send(result);
    },
  });
}
