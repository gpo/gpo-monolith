import {
  centsToPlainDecimal,
  politicalEntityTypeLetter,
  receiptStatusLetter,
} from '@gpo/tax-receipts-core';
import type { EntityKind, PrismaClient, ReceiptStatus } from '../generated/prisma/index.js';
import { parseCsv } from './csv.js';
import type { LegacyExtract, LegacyProblem } from './civicrm-extract.js';
import type { CivicrmImportPlan, CivicrmImportResult } from './civicrm-import.js';

/**
 * The CiviCRM import's reconciliation report (#191): counts and totals per
 * period and entity, from the extract and from what Cedar now holds, and a
 * receipt-by-receipt comparison with the ALL reports GPO filed with EO.
 */

export interface SpaceTotals {
  periodId: number;
  /** EO entity type letter: P, A, C, or LC */
  entity: string;
  ridingNumber: number | null;
  contributions: number;
  contributionCents: number;
  refundedContributions: number;
  /** by EO receipt status letter (I, C, L), as an ALL report files them */
  receipts: Record<'I' | 'C' | 'L', { count: number; cents: number }>;
}

function key(periodId: number, entity: string, riding: number | null): string {
  return `${periodId}|${entity}|${riding ?? ''}`;
}

function blank(periodId: number, entity: string, ridingNumber: number | null): SpaceTotals {
  return {
    periodId,
    entity,
    ridingNumber,
    contributions: 0,
    contributionCents: 0,
    refundedContributions: 0,
    receipts: { I: { count: 0, cents: 0 }, C: { count: 0, cents: 0 }, L: { count: 0, cents: 0 } },
  };
}

class Totals {
  readonly rows = new Map<string, SpaceTotals>();
  at(periodId: number, entityKind: EntityKind, riding: number | null): SpaceTotals {
    const entity = politicalEntityTypeLetter(entityKind);
    const k = key(periodId, entity, riding);
    let row = this.rows.get(k);
    if (!row) {
      row = blank(periodId, entity, riding);
      this.rows.set(k, row);
    }
    return row;
  }
  contribution(c: { periodId: number; entityKind: EntityKind; ridingNumber: number | null; amountCents: number; refunded: boolean }) {
    const row = this.at(c.periodId, c.entityKind, c.ridingNumber);
    row.contributions += 1;
    row.contributionCents += c.amountCents;
    if (c.refunded) row.refundedContributions += 1;
  }
  receipt(r: { periodId: number; entityKind: EntityKind; ridingNumber: number | null; status: ReceiptStatus; cents: number }) {
    const s = this.at(r.periodId, r.entityKind, r.ridingNumber).receipts[receiptStatusLetter(r.status)];
    s.count += 1;
    s.cents += r.cents;
  }
}

/** What the extract says, per period and entity. */
export function summarizeExtract(extract: LegacyExtract): SpaceTotals[] {
  const t = new Totals();
  const byId = new Map(extract.contributions.map((c) => [c.contributionId, c]));
  for (const c of extract.contributions) {
    t.contribution({ ...c, refunded: c.status === 'REFUNDED' });
  }
  for (const r of extract.receipts) {
    const first = byId.get(r.allocations[0]?.contributionId ?? '');
    if (!first) continue;
    const cents = r.allocations.reduce((sum, a) => {
      const c = byId.get(a.contributionId);
      return sum + (a.amountCents ?? (c ? c.amountCents - c.nonDeductibleCents : 0));
    }, 0);
    t.receipt({ ...first, status: r.status, cents });
  }
  return sorted(t);
}

/** What Cedar holds from CiviCRM, per period and entity. */
export async function summarizeCedarLegacy(prisma: PrismaClient): Promise<SpaceTotals[]> {
  const t = new Totals();
  const contributions = await prisma.contribution.findMany({
    where: { payment: { source: 'LEGACY_IMPORT' }, periodId: { not: null } },
    select: { periodId: true, entityKind: true, ridingNumber: true, amountCents: true, status: true },
  });
  for (const c of contributions) {
    t.contribution({ ...c, periodId: c.periodId!, refunded: c.status === 'REFUNDED' });
  }
  const receipts = await prisma.receipt.findMany({
    where: { numberSource: 'LEGACY' },
    select: {
      periodId: true,
      entityKind: true,
      ridingNumber: true,
      status: true,
      allocations: { select: { amountCents: true } },
    },
  });
  for (const r of receipts) {
    t.receipt({ ...r, cents: r.allocations.reduce((s, a) => s + a.amountCents, 0) });
  }
  return sorted(t);
}

function sorted(t: Totals): SpaceTotals[] {
  return [...t.rows.values()].sort(
    (a, b) =>
      a.periodId - b.periodId || a.entity.localeCompare(b.entity) || (a.ridingNumber ?? 0) - (b.ridingNumber ?? 0),
  );
}

export interface FiledAllComparison {
  file: string;
  rows: number;
  matched: number;
  /** receipts in the filed report that Cedar does not have */
  missing: string[];
  /** receipts whose status, amount, or period differ */
  differences: Array<{ receiptNumber: string; field: string; filed: string; cedar: string }>;
}

/**
 * Compare one filed ALL report with Cedar, receipt by receipt: every
 * receipt EO holds should be in Cedar with the same status, amount, and
 * period. Reads the columns by name, so both the 20-column layout GPO filed
 * before 2026 and the 21-column one work.
 */
export async function compareWithFiledAll(prisma: PrismaClient, file: string, csvText: string): Promise<FiledAllComparison> {
  const table = parseCsv(csvText);
  const needed = ['Receipt_Number', 'Receipt_Status', 'Contribution_Amount', 'Contribution_Period_ID'];
  const missingCols = needed.filter((c) => !table.header.includes(c));
  if (missingCols.length > 0) throw new Error(`${file} is not an ALL report: no ${missingCols.join(', ')} column`);

  const out: FiledAllComparison = { file, rows: table.records.length, matched: 0, missing: [], differences: [] };
  const numbers = table.records.map((r) => r.values.Receipt_Number!.trim());
  const cedar = new Map<string, { status: ReceiptStatus; periodId: number; cents: number }>();
  for (let i = 0; i < numbers.length; i += 5000) {
    const rows = await prisma.receipt.findMany({
      where: { receiptNumber: { in: numbers.slice(i, i + 5000) } },
      select: { receiptNumber: true, status: true, periodId: true, allocations: { select: { amountCents: true } } },
    });
    for (const r of rows) {
      cedar.set(r.receiptNumber, {
        status: r.status,
        periodId: r.periodId,
        cents: r.allocations.reduce((s, a) => s + a.amountCents, 0),
      });
    }
  }
  for (const rec of table.records) {
    const n = rec.values.Receipt_Number!.trim();
    const have = cedar.get(n);
    if (!have) {
      out.missing.push(n);
      continue;
    }
    const filedStatus = rec.values.Receipt_Status!.trim().toUpperCase();
    const filedAmount = rec.values.Contribution_Amount!.trim();
    const filedPeriod = rec.values.Contribution_Period_ID!.trim();
    const diffs: FiledAllComparison['differences'] = [];
    if (filedStatus !== receiptStatusLetter(have.status)) {
      diffs.push({ receiptNumber: n, field: 'status', filed: filedStatus, cedar: receiptStatusLetter(have.status) });
    }
    const filedCents = Math.round(Number(filedAmount.replace(/[$,]/g, '')) * 100);
    if (filedCents !== have.cents) {
      diffs.push({ receiptNumber: n, field: 'amount', filed: filedAmount, cedar: centsToPlainDecimal(have.cents) });
    }
    if (Number(filedPeriod) !== have.periodId) {
      diffs.push({ receiptNumber: n, field: 'period', filed: filedPeriod, cedar: String(have.periodId) });
    }
    if (diffs.length === 0) out.matched += 1;
    else out.differences.push(...diffs);
  }
  return out;
}

// ---- the report ------------------------------------------------------------

const money = (cents: number) => `$${centsToPlainDecimal(cents)}`;
const LIST_LIMIT = 50;

function totalsTable(extract: SpaceTotals[], cedar: SpaceTotals[] | null): string[] {
  const cedarBy = new Map((cedar ?? []).map((r) => [key(r.periodId, r.entity, r.ridingNumber), r]));
  const lines = [
    '| Period | Entity | Riding | Contributions | Total | Refunded | Issued (I) | Cancelled (C) | Lost (L) | Receipted total (I + L) |' +
      (cedar ? ' Cedar matches |' : ''),
    '|---|---|---|---|---|---|---|---|---|---|' + (cedar ? '---|' : ''),
  ];
  for (const r of extract) {
    const c = cedarBy.get(key(r.periodId, r.entity, r.ridingNumber));
    const same =
      c !== undefined &&
      c.contributions === r.contributions &&
      c.contributionCents === r.contributionCents &&
      (['I', 'C', 'L'] as const).every((s) => c.receipts[s].count === r.receipts[s].count && c.receipts[s].cents === r.receipts[s].cents);
    lines.push(
      `| ${r.periodId} | ${r.entity} | ${r.ridingNumber ?? ''} | ${r.contributions} | ${money(r.contributionCents)} | ` +
        `${r.refundedContributions} | ${r.receipts.I.count} | ${r.receipts.C.count} | ${r.receipts.L.count} | ` +
        `${money(r.receipts.I.cents + r.receipts.L.cents)} |` +
        (cedar ? ` ${same ? 'yes' : '**no**'} |` : ''),
    );
  }
  return lines;
}

function problemList(title: string, problems: readonly LegacyProblem[]): string[] {
  if (problems.length === 0) return [];
  const lines = ['', `## ${title} (${problems.length})`, ''];
  for (const p of problems.slice(0, LIST_LIMIT)) {
    lines.push(`- ${p.file}${p.line > 0 ? `, line ${p.line}` : ''}: ${p.message}`);
  }
  if (problems.length > LIST_LIMIT) lines.push(`- and ${problems.length - LIST_LIMIT} more, in problems.csv`);
  return lines;
}

export interface ReportInput {
  plan: CivicrmImportPlan;
  /** absent for a dry run */
  result?: CivicrmImportResult;
  cedar?: SpaceTotals[];
  filed?: FiledAllComparison[];
  generatedAt: Date;
}

export function formatReconciliationReport(input: ReportInput): string {
  const { plan, result } = input;
  const ex = plan.extract;
  const lines = [
    '# CiviCRM history import',
    '',
    `Generated ${input.generatedAt.toISOString()}. ${result ? 'The import ran.' : 'Dry run: nothing was written.'}`,
    '',
    '| | In the extract | Already in Cedar | ' + (result ? 'Written' : 'Would write') + ' |',
    '|---|---|---|---|',
    `| Periods | ${ex.periods.length} | ${ex.periods.length - plan.counts.periods} | ${result ? result.written.periods : plan.counts.periods} |`,
    `| Contributors | ${ex.contributors.length} | ${plan.existingContacts.size} | ${result ? result.written.contributors : plan.counts.contributors} |`,
    `| Contributions | ${ex.contributions.length} | ${plan.existingContributions.size} | ${result ? result.written.contributions : plan.counts.contributions} |`,
    `| Receipts | ${ex.receipts.length} | ${plan.existingReceipts.size} | ${result ? result.written.receipts : plan.counts.receipts} |`,
  ];
  if (result) {
    lines.push(
      '',
      result.sequence.before === result.sequence.after
        ? `The GPO- receipt sequence stays at ${result.sequence.after ?? 'none'}, already past every CiviCRM number.`
        : `The GPO- receipt sequence moved from ${result.sequence.before ?? 'none'} to ${result.sequence.after}, the highest CiviCRM number, so Cedar's next receipt follows it.`,
    );
  }
  if (plan.errors.length > 0) {
    lines.push('', `**The extract has ${plan.errors.length} error${plan.errors.length === 1 ? '' : 's'}. Nothing can be imported until ${plan.errors.length === 1 ? 'it is' : 'they are'} fixed.**`);
  }
  lines.push(...problemList('Errors', plan.errors));
  lines.push(...problemList('Flagged for review', plan.warnings));

  lines.push('', '## Totals per period and entity', '');
  lines.push(
    input.cedar
      ? 'From the extract, and whether Cedar now holds exactly the same counts and totals.'
      : 'From the extract.',
    '',
  );
  lines.push(...totalsTable(summarizeExtract(ex), input.cedar ?? null));

  for (const f of input.filed ?? []) {
    lines.push('', `## Compared with ${f.file}`, '');
    lines.push(
      `${f.rows} receipts filed; ${f.matched} match Cedar; ${f.missing.length} are not in Cedar; ` +
        `${f.differences.length} difference${f.differences.length === 1 ? '' : 's'}.`,
    );
    if (f.missing.length > 0) {
      lines.push('', `Not in Cedar: ${f.missing.slice(0, LIST_LIMIT).join(', ')}${f.missing.length > LIST_LIMIT ? ', ...' : ''}`);
    }
    if (f.differences.length > 0) {
      lines.push('', '| Receipt | Field | Filed | Cedar |', '|---|---|---|---|');
      for (const d of f.differences.slice(0, LIST_LIMIT)) {
        lines.push(`| ${d.receiptNumber} | ${d.field} | ${d.filed} | ${d.cedar} |`);
      }
    }
  }
  return lines.join('\n') + '\n';
}

/** Every error and warning, for the CFO to work through in a spreadsheet. */
export function formatProblemsCsv(plan: CivicrmImportPlan): string {
  const q = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const rows = [
    'severity,file,line,message',
    ...plan.errors.map((p) => ['error', p.file, String(p.line), p.message].map(q).join(',')),
    ...plan.warnings.map((p) => ['review', p.file, String(p.line), p.message].map(q).join(',')),
  ];
  return rows.join('\n') + '\n';
}
