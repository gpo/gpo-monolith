import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { EntityKind, EntityReportKind } from '@gpo/tax-receipts-core';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { canSeeRiding } from '../auth/abilities.js';
import { generateAllReport } from '../reports/all-report.js';
import {
  getEntityReportDetail,
  listEntityReports,
  markEntityReportSentToCfo,
} from '../reports/entity-reports.js';
import { coversManyRidings } from '../reports/load-receipts.js';
import { generateS2p2Report } from '../reports/s2p2-report.js';
import type { SessionUser } from '../plugins/auth.js';

/**
 * Entity reports screen (ticket 4.5, screens.md screen 10). Generation covers
 * one entity kind's file: the party, the leadership contestants, one
 * riding's association or campaign, or (#189) every association or every
 * campaign in the period, with `ridingNumber: null`. Each row names its own
 * entity from the recipient-name registry; nothing is typed. The combined
 * all-entities file stays callable only from server-side code.
 *
 * A report covering more than one riding (every association, every
 * campaign, or the combined file) holds every riding's contributors, so only
 * a user who can see every riding can generate, list, open, or download one
 * (#189).
 *
 * Reading a generated report (the list, its detail, and the CSV) needs
 * `read EntityReport` (the `entityReport.read` permission), not just a
 * session: EO evaluation row 66 expects report access to be a role given
 * only to privileged users. Riding scope still applies on top.
 */
export async function entityReportRoutes(
  app: FastifyInstance,
  opts: { storageDir: string },
): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();

  const PeriodParams = z.object({ periodId: z.coerce.number().int() });

  /** Whether this user may see a report with this scope: its riding, or
   *  every riding for one covering many. */
  const canSeeReport = (
    user: SessionUser,
    report: { entityKind: string | null; ridingNumber: number | null },
  ): boolean =>
    coversManyRidings(report as Parameters<typeof coversManyRidings>[0])
      ? user.allRidings
      : canSeeRiding(user, report.ridingNumber);

  r.route({
    method: 'GET',
    url: '/periods/:periodId/entity-reports',
    schema: { params: PeriodParams },
    handler: async (request, reply) => {
      const user = request.user as SessionUser | undefined;
      if (!user) return reply.code(401).send({ error: 'authentication required' });
      if (!request.ability.can('read', 'EntityReport')) {
        return reply.code(403).send({ error: 'not permitted to view entity reports' });
      }

      const all = await listEntityReports(app.prisma, request.params.periodId);
      const visible = all.filter((r) => canSeeReport(user, r));
      return reply.send({ data: visible });
    },
  });

  const GenerateEntityReportBody = z.object({
    kind: EntityReportKind,
    entityKind: EntityKind,
    /** null for the party, leadership, or every riding's association or
     *  campaign */
    ridingNumber: z.number().int().min(1).max(124).nullable(),
    reason: z.string().min(3),
  });

  r.route({
    method: 'POST',
    url: '/periods/:periodId/entity-reports',
    schema: { params: PeriodParams, body: GenerateEntityReportBody },
    handler: async (request, reply) => {
      const user = request.user as SessionUser | undefined;
      if (!user) return reply.code(401).send({ error: 'authentication required' });
      if (!request.ability.can('create', 'EntityReport')) {
        return reply.code(403).send({ error: 'not permitted to generate entity reports' });
      }
      if (!canSeeReport(user, request.body)) {
        return reply.code(403).send({
          error: coversManyRidings(request.body)
            ? 'only a user who can see every riding can generate a report covering more than one riding'
            : 'not permitted to see this riding',
        });
      }
      if (
        request.body.ridingNumber !== null &&
        (request.body.entityKind === 'PARTY' || request.body.entityKind === 'LEADERSHIP')
      ) {
        return reply.code(400).send({ error: `a ${request.body.entityKind} report has no riding` });
      }

      const scope = {
        periodId: request.params.periodId,
        entityKind: request.body.entityKind,
        ridingNumber: request.body.ridingNumber,
        actorUserId: user.id,
        reason: request.body.reason,
      };

      const result =
        request.body.kind === 'ALL'
          ? await generateAllReport({ prisma: app.prisma, storageDir: opts.storageDir }, scope)
          : await generateS2p2Report({ prisma: app.prisma, storageDir: opts.storageDir }, scope);
      return reply.code(201).send(result);
    },
  });

  const EntityReportIdParams = z.object({ id: z.string() });

  r.route({
    method: 'GET',
    url: '/entity-reports/:id',
    schema: { params: EntityReportIdParams },
    handler: async (request, reply) => {
      const user = request.user as SessionUser | undefined;
      if (!user) return reply.code(401).send({ error: 'authentication required' });
      if (!request.ability.can('read', 'EntityReport')) {
        return reply.code(403).send({ error: 'not permitted to view entity reports' });
      }

      const detail = await getEntityReportDetail(app.prisma, request.params.id);
      if (!canSeeReport(user, detail.report)) {
        return reply.code(403).send({ error: 'not permitted to see this riding' });
      }
      return reply.send(detail);
    },
  });

  r.route({
    method: 'GET',
    url: '/entity-reports/:id/csv',
    schema: { params: EntityReportIdParams },
    handler: async (request, reply) => {
      const user = request.user as SessionUser | undefined;
      if (!user) return reply.code(401).send({ error: 'authentication required' });
      if (!request.ability.can('read', 'EntityReport')) {
        return reply.code(403).send({ error: 'not permitted to view entity reports' });
      }

      const report = await app.prisma.entityReport.findUnique({
        where: { id: request.params.id },
        include: { artifact: true },
      });
      if (!report?.artifact) return reply.code(404).send({ error: 'not found' });
      if (!canSeeReport(user, report)) {
        return reply.code(403).send({ error: 'not permitted to see this riding' });
      }

      const bytes = await readFile(path.join(opts.storageDir, report.artifact.uri));
      const filename = `${report.kind}-period${report.periodId}-${report.id}.csv`;
      return reply
        .header('content-type', 'text/csv')
        .header('content-disposition', `attachment; filename="${filename}"`)
        .send(bytes);
    },
  });

  const SentToCfoBody = z.object({ reason: z.string().min(3) });

  r.route({
    method: 'POST',
    url: '/entity-reports/:id/sent-to-cfo',
    schema: { params: EntityReportIdParams, body: SentToCfoBody },
    handler: async (request, reply) => {
      const user = request.user as SessionUser | undefined;
      if (!user) return reply.code(401).send({ error: 'authentication required' });
      if (!request.ability.can('share', 'EntityReport')) {
        return reply.code(403).send({ error: 'not permitted to mark reports as sent' });
      }

      const updated = await markEntityReportSentToCfo(app.prisma, request.params.id, user.id, request.body.reason);
      return reply.send(updated);
    },
  });
}
