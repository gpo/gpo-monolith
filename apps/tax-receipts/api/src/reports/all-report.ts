import { randomUUID } from 'node:crypto';
import {
  buildAllReportRow,
  formatAllReportCsv,
  type AllReportRow,
  type AllReportSourceRow,
  type ReceivableFlag,
} from '@gpo/tax-receipts-core';
import { storeArtifact } from '../artifacts/store.js';
import { withChangeLog } from '../changelog/write.js';
import type { Prisma, PrismaClient } from '../generated/prisma/index.js';
import {
  loadReportReceipts,
  registryLabelResolver,
  type EntityReportIncludedSet,
  type ReportScope,
} from './load-receipts.js';

/**
 * ALL report generator (ticket 4.1): screens.md screen 10's per-entity file,
 * plus the combined all-entities file EO also expects (eo-reporting.md §2).
 * One generator serves both: omit `entityKind`/`ridingNumber` for the
 * combined file, supply them for one entity's own file, or an entity kind
 * with `ridingNumber: null` for every association or every campaign (#189).
 * Each row's Political_Entity comes from the registry
 * (`registryLabelResolver`), never typed. Column mapping and
 * derivations live in `@gpo/tax-receipts-core`'s `all-report.ts`
 * (pure/testable); this module is just the label lookup and
 * the artifact + EntityReport write on top of `load-receipts.ts`'s shared
 * fetch (also used by S2P2, ticket 4.2 — REP2 needs both reports to agree on
 * what's included).
 *
 * The REP4/REP6 export gate (ticket 4.3) runs inside `loadReportReceipts`
 * itself, so every caller gets it — see load-receipts.ts's header comment.
 */

export type { ReportScope as AllReportScope };
export {
  ReportScopeError as AllReportScopeError,
  InconsistentCombinedReceiptError,
  MissingContributionMetadataError,
  ReportExportBlockedError,
} from './load-receipts.js';

export interface GenerateAllReportDeps {
  prisma: PrismaClient;
  storageDir: string;
}

export interface GenerateAllReportInput extends ReportScope {
  actorUserId: string;
  reason: string;
}

export interface GeneratedAllReport {
  entityReportId: string;
  artifactId: string;
  rowCount: number;
  csv: string;
  /** REP6's non-blocking receivable flags — see load-receipts.ts's
   *  `LoadedReport.receivable` doc comment. */
  receivable: ReceivableFlag[];
}

export async function generateAllReport(
  deps: GenerateAllReportDeps,
  input: GenerateAllReportInput,
): Promise<GeneratedAllReport> {
  const { prisma } = deps;
  const { rows: loaded, receivable } = await loadReportReceipts(prisma, input);

  // each row names its own entity from the registry, nothing typed (#189)
  const labelFor = await registryLabelResolver(prisma, input.periodId, loaded);
  const rows = loaded.map((row) => {
    const source: AllReportSourceRow = {
      receiptNumber: row.receiptNumber,
      status: row.status,
      entityKind: row.entityKind,
      periodId: row.periodId,
      issueDate: row.issueDate,
      amountCents: row.amountCents,
      acceptedAt: row.acceptedAt,
      goodsServices: row.goodsServices,
      receivedBy: row.receivedBy,
      eoContributorId: row.eoContributorId,
      contributorLastName: row.contributorLastName,
      contributorFirstName: row.contributorFirstName,
      addressLine1: row.addressLine1,
      city: row.city,
      province: row.province,
      postalCode: row.postalCode,
    };
    const label = labelFor({
      ridingNumber: row.ridingNumber,
      entityKind: row.entityKind,
      leadershipContestant: row.leadershipContestant,
    });
    return buildAllReportRow(source, label);
  });

  const csv = formatAllReportCsv(rows);
  const artifact = await storeArtifact(deps, {
    kind: 'CSV',
    bytes: Buffer.from(csv, 'utf8'),
    extension: 'csv',
  });

  const correlationId = randomUUID();
  const entityReport = await withChangeLog(
    prisma,
    { userId: input.actorUserId, reason: input.reason, correlationId },
    async (ctx) => {
      const created = await ctx.tx.entityReport.create({
        data: {
          ridingNumber: input.ridingNumber ?? null,
          entityKind: input.entityKind ?? null,
          periodId: input.periodId,
          kind: 'ALL',
          artifactId: artifact.id,
          includedSet: {
            receiptIds: loaded.map((r) => r.receiptId),
            rows,
          } satisfies EntityReportIncludedSet<AllReportRow> as unknown as Prisma.InputJsonValue,
        },
      });
      await ctx.log({
        subjectType: 'EntityReport',
        subjectId: created.id,
        after: { artifactId: artifact.id, rowCount: rows.length, kind: 'ALL' },
      });
      if (loaded.length > 0) {
        await ctx.tx.entityReportReceipt.createMany({
          data: loaded.map((r) => ({ entityReportId: created.id, receiptId: r.receiptId })),
        });
      }
      return created;
    },
  );

  return { entityReportId: entityReport.id, artifactId: artifact.id, rowCount: rows.length, csv, receivable };
}
