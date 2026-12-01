import { MissingRecipientNameError, RecipientNameError } from './receipts/recipient.js';
import type { PgBoss } from 'pg-boss';
import { sweepRoutes } from './routes/sweeps.js';
import type { QomonApi } from '@gpo/qomon-client';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import type { PrismaClient } from './generated/prisma/index.js';
import type { DispatchOptions } from './delivery/dispatcher.js';
import { DevEmailProvider } from './delivery/dev-provider.js';
import type { EmailProvider } from './delivery/email-provider.js';
import { IssuanceDisabledError } from './auth/kill-switch.js';
import { ChangeLogError } from './changelog/write.js';
import { BulkEditEmptyChangesError, BulkEditTooLargeError } from './contributions/bulk-edit.js';
import {
  ContributionNotFoundError,
  MetadataWriteBlockedError,
} from './contributions/metadata-edit.js';
import {
  DonorPrecheckTokenExpiredError,
  DonorPrecheckTokenNotFoundError,
} from './donors/precheck.js';
import { EntityReportNotFoundError } from './reports/entity-reports.js';
import { ReceiptNotFoundError, TerminalReceiptError } from './receipts/errors.js';
import {
  DuplicateForeignReceiptNumberError,
  ForeignReceiptNumberFormatError,
} from './receipts/foreign.js';
import {
  AllocationOverageError,
  CombinedReceiptConflictError,
  MissingAddressError,
  ReceiptIssuanceValidationError,
} from './receipts/issue.js';
import {
  InconsistentCombinedReceiptError,
  MissingContributionMetadataError,
  ReportExportBlockedError,
  ReportScopeError,
} from './reports/load-receipts.js';
import { AmendmentWorkItemError, ContributionNotRtdReportedError } from './rtd/dc1a.js';
import {
  RtdFilingAlreadySentError,
  RtdFilingNotFoundError,
  RtdSendBlockedError,
  UnsupportedFilingKindError,
} from './rtd/mark-sent.js';
import { RtdAlreadyIncludedError, RtdExportBlockedError, RtdPrepareSelectionError } from './rtd/prepare.js';
import { SpaceIssuanceBlockedError } from './space/issuance.js';
import { WorkItemAlreadyClosedError, WorkItemNotFoundError } from './work-items/resolve.js';
import authPlugin from './plugins/auth.js';
import { qomonFromSettings, type BuildQomon, type QomonSource } from './qomon/settings.js';
import prismaPlugin from './plugins/prisma.js';
import { adminRoutes } from './routes/admin.js';
import { changeLogRoutes } from './routes/change-log.js';
import { contactRoutes } from './routes/contacts.js';
import { contributionRoutes } from './routes/contributions.js';
import { correctionRoutes } from './routes/corrections.js';
import { deliveryRoutes } from './routes/delivery.js';
import { donorPrecheckRoutes } from './routes/donor-precheck.js';
import { entityReportRoutes } from './routes/entity-reports.js';
import { healthRoutes } from './routes/health.js';
import { killSwitchRoutes } from './routes/kill-switch.js';
import { paymentRoutes } from './routes/payments.js';
import { cardPaymentRoutes } from './routes/card-payments.js';
import type { CardProcessor } from './card-payments/processor.js';
import { receiptRoutes } from './routes/receipts.js';
import { rtdRoutes } from './routes/rtd.js';
import { sessionRoutes } from './routes/session.js';
import { spaceRoutes } from './routes/spaces.js';
import { syncRoutes } from './routes/sync.js';
import { validationRoutes } from './routes/validation.js';
import { workItemRoutes } from './routes/work-items.js';

export interface BuildAppOptions {
  sweepQueue?: PgBoss;
  prisma: PrismaClient;
  /** whether the app owns the client's lifecycle (disconnect on close). */
  ownsPrisma?: boolean;
  sessionSecret: string;
  secureCookie?: boolean;
  trustProxy?: boolean;
  logger?: boolean;
  /** tests only: a fixed party-level Qomon client, in place of the one
   *  QomonSettings (Admin > Qomon) configures. Whether there is a party
   *  client decides who owns contacts (D13): with one, contributors added
   *  or edited in the tool are written to Qomon first; without one, the
   *  tool owns them, and a party mirror sweep 404s. */
  qomon?: QomonApi;
  /** tests only: how the party client is built from QomonSettings */
  buildQomon?: BuildQomon;
  /** overrides how a riding's own Qomon client is built (tests only). */
  buildRidingQomon?: (riding: { qomonApiKey: string; qomonApiBase: string | null }) => QomonApi;
  /** where receipt PDF artifacts are written (ticket 3.1); see env.ts. */
  artifactStorageDir?: string;
  /** sends receipt and pre-check email (ticket 3.6); defaults to the dev
   *  adapter, which sends nothing */
  emailProvider?: EmailProvider;
  /** pacing for the on-demand dispatch route; see env.ts */
  emailDispatch?: DispatchOptions;
  /** EMAIL_LIVE_SENDING_ALLOWED; defaults to false, so nothing is really
   *  sent unless the environment says so */
  emailLiveSendingAllowed?: boolean;
  /** the web app's origin, for links in donor email */
  publicWebUrl?: string;
  /** takes card payments (virtual terminal, #183); null or absent turns
   *  them off. See card-payments/processor-factory.ts. */
  cardProcessor?: CardProcessor | null;
  /** tests only: the clock card payments read (periods, room) */
  now?: () => Date;
}

export async function buildApp(opts: BuildAppOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opts.logger ?? false,
    trustProxy: opts.trustProxy ?? false,
    genReqId: () => crypto.randomUUID(),
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof IssuanceDisabledError) {
      return reply.code(423).send({ error: error.message });
    }
    if (error instanceof ChangeLogError) {
      return reply.code(400).send({ error: error.message });
    }
    if (
      error instanceof ContributionNotFoundError ||
      error instanceof WorkItemNotFoundError ||
      error instanceof EntityReportNotFoundError ||
      error instanceof ReceiptNotFoundError
    ) {
      return reply.code(404).send({ error: error.message });
    }
    if (error instanceof TerminalReceiptError) {
      return reply.code(409).send({ error: error.message });
    }
    if (error instanceof WorkItemAlreadyClosedError) {
      return reply.code(409).send({ error: error.message });
    }
    if (error instanceof MetadataWriteBlockedError) {
      return reply.code(409).send({ error: error.message });
    }
    if (error instanceof AllocationOverageError) {
      return reply.code(409).send({ error: error.message });
    }
    if (error instanceof ReceiptIssuanceValidationError || error instanceof CombinedReceiptConflictError) {
      return reply.code(400).send({ error: error.message });
    }
    if (error instanceof MissingAddressError) {
      return reply.code(422).send({ error: error.message });
    }
    if (error instanceof MissingRecipientNameError) {
      return reply.code(422).send({ error: error.message, missingRecipientNames: error.missing });
    }
    if (error instanceof RecipientNameError) {
      return reply.code(422).send({ error: error.message });
    }
    if (error instanceof DuplicateForeignReceiptNumberError) {
      return reply.code(409).send({ error: error.message });
    }
    if (error instanceof ForeignReceiptNumberFormatError) {
      return reply.code(400).send({ error: error.message });
    }
    if (error instanceof DonorPrecheckTokenNotFoundError) {
      return reply.code(404).send({ error: error.message });
    }
    if (error instanceof DonorPrecheckTokenExpiredError) {
      return reply.code(410).send({ error: error.message });
    }
    if (error instanceof SpaceIssuanceBlockedError) {
      return reply.code(409).send({ error: error.message, blockers: error.blockers });
    }
    if (error instanceof ReportExportBlockedError) {
      return reply.code(409).send({ error: error.message, findings: error.findings });
    }
    if (error instanceof RtdExportBlockedError || error instanceof RtdSendBlockedError) {
      return reply.code(409).send({ error: error.message, blocked: error.blocked });
    }
    if (
      error instanceof RtdPrepareSelectionError ||
      error instanceof RtdAlreadyIncludedError ||
      error instanceof RtdFilingNotFoundError ||
      error instanceof RtdFilingAlreadySentError ||
      error instanceof UnsupportedFilingKindError ||
      error instanceof ContributionNotRtdReportedError ||
      error instanceof AmendmentWorkItemError
    ) {
      return reply.code(error.statusCode).send({ error: error.message });
    }
    if (error instanceof ReportScopeError) {
      return reply.code(400).send({ error: error.message });
    }
    if (error instanceof InconsistentCombinedReceiptError || error instanceof MissingContributionMetadataError) {
      return reply.code(422).send({ error: error.message });
    }
    if (error instanceof BulkEditTooLargeError) {
      return reply.code(413).send({ error: error.message });
    }
    if (error instanceof BulkEditEmptyChangesError) {
      return reply.code(400).send({ error: error.message });
    }
    if (error.validation) {
      return reply
        .code(400)
        .send({ error: 'validation failed', detail: error.message });
    }
    const status = error.statusCode ?? 500;
    if (status >= 500) request.log.error({ err: error }, 'unhandled error');
    return reply.code(status).send({
      error: status < 500 ? error.message : 'internal error',
    });
  });

  await app.register(prismaPlugin, {
    prisma: opts.prisma,
    owns: opts.ownsPrisma ?? false,
  });
  await app.register(authPlugin, {
    prisma: opts.prisma,
    sessionSecret: opts.sessionSecret,
    secureCookie: opts.secureCookie ?? false,
  });

  await app.register(healthRoutes);
  await app.register(sessionRoutes);
  await app.register(killSwitchRoutes);
  const fixedQomon = opts.qomon;
  const qomon: QomonSource = fixedQomon
    ? () => Promise.resolve(fixedQomon)
    : qomonFromSettings(opts.prisma, opts.buildQomon);
  await app.register(sweepRoutes, { queue: opts.sweepQueue });
  await app.register(syncRoutes, {
    qomon: fixedQomon ? qomon : undefined,
    buildQomon: opts.buildQomon,
    buildRidingQomon: opts.buildRidingQomon,
  });
  await app.register(contributionRoutes);
  await app.register(contactRoutes, { qomon });
  await app.register(paymentRoutes);
  await app.register(cardPaymentRoutes, {
    processor: opts.cardProcessor ?? null,
    now: opts.now ?? (() => new Date()),
  });
  await app.register(donorPrecheckRoutes);
  await app.register(receiptRoutes, {
    storageDir: opts.artifactStorageDir ?? './storage/artifacts',
  });
  await app.register(correctionRoutes, {
    storageDir: opts.artifactStorageDir ?? './storage/artifacts',
  });
  await app.register(validationRoutes);
  await app.register(workItemRoutes);
  await app.register(spaceRoutes, {
    storageDir: opts.artifactStorageDir ?? './storage/artifacts',
    publicWebUrl: opts.publicWebUrl ?? 'http://localhost:5173',
  });
  await app.register(deliveryRoutes, {
    storageDir: opts.artifactStorageDir ?? './storage/artifacts',
    emailProvider: opts.emailProvider ?? new DevEmailProvider(),
    dispatch: opts.emailDispatch,
    liveSendingAllowed: opts.emailLiveSendingAllowed ?? false,
  });
  await app.register(entityReportRoutes, {
    storageDir: opts.artifactStorageDir ?? './storage/artifacts',
  });
  await app.register(rtdRoutes, {
    storageDir: opts.artifactStorageDir ?? './storage/artifacts',
  });
  await app.register(changeLogRoutes);
  await app.register(adminRoutes);

  return app;
}
