import { etInstantFromLocal } from '@gpo/tax-receipts-core';
import type {
  ContributionStatus,
  EntityKind,
  PaymentMethod,
  PeriodKind,
  ReceivedBy,
  ReceiptStatus,
} from '../generated/prisma/index.js';
import { parseCsv, type CsvRecord, type CsvTable } from './csv.js';

/**
 * The CiviCRM history extract (#191): what the import reads, checked before
 * anything is written.
 *
 * The extract is a folder of CSV files, one per kind of record, described
 * column by column in docs/tax-receipts-tool/civicrm-import.md:
 *
 * - `contributors.csv`: one row per CiviCRM contact that gave;
 * - `contributions.csv`: one row per contribution, with its EO period,
 *   entity, and riding;
 * - `receipts.csv`: one row per receipt CiviCRM issued, cancelled, or
 *   recorded as lost, with the contributions it covers and for how much;
 * - `periods.csv` (optional): EO periods Cedar does not have yet.
 *
 * Reading the extract never touches the database. It returns the parsed
 * records plus two lists: `errors`, which stop the import (a value that
 * cannot be read, a reference to something that does not exist, a receipt
 * that would break one of Cedar's invariants), and `warnings`, anomalies the
 * import keeps and flags for the CFO (an organization contributor from
 * before the ban, a receipt with no address, a contribution never
 * receipted).
 */

export interface LegacyProblem {
  file: string;
  /** 1-based line in the file; 0 for a problem with the whole file */
  line: number;
  message: string;
}

export interface LegacyAddress {
  street: string;
  city: string;
  province: string;
  postalCode: string;
  country: string;
}

export interface LegacyContributor {
  line: number;
  /** the CiviCRM contact id, kept as Cedar's contributor id */
  contributorId: string;
  firstName: string | null;
  lastName: string | null;
  organizationName: string | null;
  /** the display name: first and last, or the organization */
  name: string;
  email: string | null;
  address: LegacyAddress | null;
  /** CiviCRM's contributor type letter (I, or C/U for an organization) */
  contributorType: string;
}

export interface LegacyContribution {
  line: number;
  contributionId: string;
  contributorId: string;
  amountCents: number;
  nonDeductibleCents: number;
  acceptedAt: Date;
  periodId: number;
  entityKind: EntityKind;
  ridingNumber: number | null;
  leadershipContestant: string | null;
  receivedBy: ReceivedBy;
  goodsServices: boolean;
  method: PaymentMethod;
  status: Extract<ContributionStatus, 'ACTIVE' | 'REFUNDED'>;
  sourceCode: string;
  note: string | null;
}

export interface LegacyAllocation {
  contributionId: string;
  /** null: the contribution's whole eligible amount */
  amountCents: number | null;
}

export interface LegacyReceipt {
  line: number;
  receiptNumber: string;
  contributorId: string;
  issueDate: Date;
  status: ReceiptStatus;
  /** "Received By" as printed; null to work it out from the contribution */
  recipientName: string | null;
  /** the name as printed; null for the contributor's name */
  nameOnReceipt: string | null;
  /** the address as printed; null for the contributor's address */
  address: LegacyAddress | null;
  /** the receipt that replaced this cancelled one */
  replacedBy: string | null;
  allocations: LegacyAllocation[];
}

export interface LegacyPeriod {
  line: number;
  id: number;
  name: string;
  kind: PeriodKind;
  startsAt: Date;
  endsAt: Date;
  ridingNumbers: number[];
}

export interface LegacyExtract {
  contributors: LegacyContributor[];
  contributions: LegacyContribution[];
  receipts: LegacyReceipt[];
  periods: LegacyPeriod[];
}

export interface ReadExtractResult {
  extract: LegacyExtract;
  errors: LegacyProblem[];
  warnings: LegacyProblem[];
}

export interface ExtractFiles {
  contributors: string;
  contributions: string;
  receipts: string;
  periods?: string;
}

/** Contributor ids at or above this are Cedar's own (#170). */
export const CIVICRM_CONTRIBUTOR_ID_LIMIT = 10_000_000;

const ENTITY_CODES: Record<string, EntityKind> = {
  P: 'PARTY',
  PARTY: 'PARTY',
  A: 'CA',
  CA: 'CA',
  C: 'CAMPAIGN',
  CAMPAIGN: 'CAMPAIGN',
  LC: 'LEADERSHIP',
  LEADERSHIP: 'LEADERSHIP',
};

const RECEIPT_STATUS_CODES: Record<string, ReceiptStatus> = {
  I: 'ISSUED',
  ISSUED: 'ISSUED',
  C: 'CANCELLED',
  CANCELLED: 'CANCELLED',
  V: 'VOID',
  VOID: 'VOID',
  L: 'LOST',
  LOST: 'LOST',
};

const METHODS: readonly PaymentMethod[] = ['CARD', 'CHEQUE', 'CASH', 'PAD', 'EFT', 'IN_KIND', 'OTHER'];
const PERIOD_KINDS: readonly PeriodKind[] = ['ANNUAL', 'GENERAL_ELECTION', 'BY_ELECTION'];

const COLUMNS = {
  contributors: ['contact_id', 'first_name', 'last_name'],
  contributions: ['contribution_id', 'contact_id', 'amount', 'received_date', 'period_id', 'entity'],
  receipts: ['receipt_number', 'contact_id', 'issue_date', 'status', 'allocations'],
  periods: ['period_id', 'name', 'kind', 'starts_on', 'ends_on'],
} as const;

/** Dollars as written in an export ("1,234.50", "$25", "25.5") to cents. */
export function parseDollars(value: string): number | null {
  const v = value.trim().replace(/^\$/, '').replace(/,/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(v)) return null;
  const [whole, frac = ''] = v.split('.');
  return Number(whole) * 100 + Number(frac.padEnd(2, '0'));
}

class FileReader {
  constructor(
    readonly file: string,
    private readonly errors: LegacyProblem[],
  ) {}

  table(text: string | undefined, required: readonly string[]): CsvTable | null {
    if (text === undefined) return null;
    let table: CsvTable;
    try {
      table = parseCsv(text);
    } catch (err) {
      this.error(0, (err as Error).message);
      return null;
    }
    const missing = required.filter((c) => !table.header.includes(c));
    if (missing.length > 0) {
      this.error(0, `missing column${missing.length > 1 ? 's' : ''} ${missing.join(', ')}`);
      return null;
    }
    return table;
  }

  error(line: number, message: string): void {
    this.errors.push({ file: this.file, line, message });
  }
}

function get(r: CsvRecord, column: string): string {
  return (r.values[column] ?? '').trim();
}

function opt(r: CsvRecord, column: string): string | null {
  const v = get(r, column);
  return v === '' ? null : v;
}

function readAddress(r: CsvRecord): LegacyAddress | null {
  const street = get(r, 'street_address');
  const city = get(r, 'city');
  const postalCode = get(r, 'postal_code').toUpperCase();
  if (!street && !city && !postalCode) return null;
  return {
    street,
    city,
    province: get(r, 'province') || 'ON',
    postalCode,
    country: get(r, 'country') || 'CA',
  };
}

function addressComplete(a: LegacyAddress | null): boolean {
  return a !== null && a.street !== '' && a.city !== '' && a.postalCode !== '';
}

function readContributors(
  t: CsvTable,
  r: FileReader,
  warn: (line: number, m: string) => void,
): LegacyContributor[] {
  const out: LegacyContributor[] = [];
  const seen = new Set<string>();
  for (const rec of t.records) {
    const id = get(rec, 'contact_id');
    if (!/^\d+$/.test(id) || Number(id) < 1 || Number(id) >= CIVICRM_CONTRIBUTOR_ID_LIMIT) {
      r.error(rec.line, `contact_id "${id}" is not a CiviCRM contact id (a whole number below 10,000,000)`);
      continue;
    }
    const contributorId = String(Number(id));
    if (seen.has(contributorId)) {
      r.error(rec.line, `contact ${contributorId} appears more than once`);
      continue;
    }
    seen.add(contributorId);
    const firstName = opt(rec, 'first_name');
    const lastName = opt(rec, 'last_name');
    const organizationName = opt(rec, 'organization_name');
    const name = [firstName, lastName].filter(Boolean).join(' ') || organizationName;
    if (!name) {
      r.error(rec.line, `contact ${contributorId} has no name`);
      continue;
    }
    const contributorType = (opt(rec, 'contributor_type') ?? 'I').toUpperCase();
    if (contributorType !== 'I') {
      warn(
        rec.line,
        `contact ${contributorId} (${name}) is contributor type ${contributorType}, not an individual; ` +
          'kept as history, though Ontario now accepts contributions from individuals only',
      );
    }
    const address = readAddress(rec);
    out.push({
      line: rec.line,
      contributorId,
      firstName,
      lastName: lastName ?? (firstName ? null : organizationName),
      organizationName,
      name,
      email: opt(rec, 'email'),
      address,
      contributorType,
    });
  }
  return out;
}

function readContributions(t: CsvTable, r: FileReader): LegacyContribution[] {
  const out: LegacyContribution[] = [];
  const seen = new Set<string>();
  for (const rec of t.records) {
    const id = get(rec, 'contribution_id');
    const at = (m: string) => r.error(rec.line, `contribution ${id || '(no id)'}: ${m}`);
    if (!id) {
      at('contribution_id is blank');
      continue;
    }
    if (seen.has(id)) {
      at('appears more than once');
      continue;
    }
    seen.add(id);
    const contactId = get(rec, 'contact_id');
    const amountCents = parseDollars(get(rec, 'amount'));
    const nd = get(rec, 'non_deductible_amount');
    const nonDeductibleCents = nd === '' ? 0 : parseDollars(nd);
    const acceptedAt = etInstantFromLocal(get(rec, 'received_date'));
    const periodId = Number(get(rec, 'period_id'));
    const entityKind = ENTITY_CODES[get(rec, 'entity').toUpperCase()];
    const ridingRaw = get(rec, 'riding_number');
    const ridingNumber = ridingRaw === '' ? null : Number(ridingRaw);
    const receivedByRaw = (opt(rec, 'received_by') ?? 'GPO').toUpperCase();
    const typeRaw = (opt(rec, 'contribution_type') ?? 'MO').toUpperCase();
    const methodRaw = (opt(rec, 'payment_method') ?? 'OTHER').toUpperCase().replace(/[ -]/g, '_');
    const statusRaw = (opt(rec, 'status') ?? 'RECEIVED').toUpperCase();

    const problems: string[] = [];
    if (!/^\d+$/.test(contactId)) problems.push(`contact_id "${contactId}" is not a number`);
    if (amountCents === null || amountCents <= 0) problems.push(`amount "${get(rec, 'amount')}" is not a positive amount`);
    if (nonDeductibleCents === null) problems.push(`non_deductible_amount "${nd}" is not an amount`);
    else if (amountCents !== null && nonDeductibleCents > amountCents) {
      problems.push('non_deductible_amount is more than the amount');
    }
    if (!acceptedAt) problems.push(`received_date "${get(rec, 'received_date')}" is not a date (YYYY-MM-DD)`);
    if (!Number.isInteger(periodId) || periodId < 1) problems.push(`period_id "${get(rec, 'period_id')}" is not an EO period id`);
    if (!entityKind) problems.push(`entity "${get(rec, 'entity')}" is not P, A, C, or LC`);
    if (ridingNumber !== null && (!Number.isInteger(ridingNumber) || ridingNumber < 1)) {
      problems.push(`riding_number "${ridingRaw}" is not a riding number`);
    }
    if ((entityKind === 'CA' || entityKind === 'CAMPAIGN') && ridingNumber === null) {
      problems.push('an association or campaign contribution needs its riding_number');
    }
    if ((entityKind === 'PARTY' || entityKind === 'LEADERSHIP') && ridingNumber !== null) {
      problems.push('a party or leadership contribution has no riding_number');
    }
    const leadershipContestant = opt(rec, 'leadership_contestant');
    if (entityKind === 'LEADERSHIP' && !leadershipContestant) {
      problems.push('a leadership contribution needs its leadership_contestant');
    }
    if (receivedByRaw !== 'GPO' && receivedByRaw !== 'ENTITY') problems.push(`received_by "${receivedByRaw}" is not GPO or ENTITY`);
    if (typeRaw !== 'MO' && typeRaw !== 'GS') problems.push(`contribution_type "${typeRaw}" is not MO or GS`);
    if (!METHODS.includes(methodRaw as PaymentMethod)) problems.push(`payment_method "${methodRaw}" is not one of ${METHODS.join(', ')}`);
    if (statusRaw !== 'RECEIVED' && statusRaw !== 'REFUNDED') {
      problems.push(`status "${statusRaw}" is not RECEIVED or REFUNDED (leave out contributions that were never received)`);
    }
    if (problems.length > 0) {
      problems.forEach(at);
      continue;
    }
    out.push({
      line: rec.line,
      contributionId: id,
      contributorId: String(Number(contactId)),
      amountCents: amountCents!,
      nonDeductibleCents: nonDeductibleCents!,
      acceptedAt: acceptedAt!,
      periodId,
      entityKind: entityKind!,
      ridingNumber,
      leadershipContestant: entityKind === 'LEADERSHIP' ? leadershipContestant : null,
      receivedBy: receivedByRaw as ReceivedBy,
      goodsServices: typeRaw === 'GS',
      method: methodRaw as PaymentMethod,
      status: statusRaw === 'REFUNDED' ? 'REFUNDED' : 'ACTIVE',
      sourceCode: get(rec, 'source_code'),
      note: opt(rec, 'note'),
    });
  }
  return out;
}

function readAllocations(value: string): LegacyAllocation[] | null {
  const parts = value
    .split(';')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  const out: LegacyAllocation[] = [];
  for (const p of parts) {
    const [cid, amt] = p.split(':').map((s) => s.trim());
    if (!cid) return null;
    if (amt === undefined || amt === '') {
      out.push({ contributionId: cid, amountCents: null });
      continue;
    }
    const cents = parseDollars(amt);
    if (cents === null || cents <= 0) return null;
    out.push({ contributionId: cid, amountCents: cents });
  }
  return out;
}

function readReceipts(t: CsvTable, r: FileReader): LegacyReceipt[] {
  const out: LegacyReceipt[] = [];
  const seen = new Set<string>();
  for (const rec of t.records) {
    const number = get(rec, 'receipt_number');
    const at = (m: string) => r.error(rec.line, `receipt ${number || '(no number)'}: ${m}`);
    if (!number) {
      at('receipt_number is blank');
      continue;
    }
    if (seen.has(number)) {
      at('appears more than once');
      continue;
    }
    seen.add(number);
    const contactId = get(rec, 'contact_id');
    const issueDate = etInstantFromLocal(get(rec, 'issue_date'));
    const status = RECEIPT_STATUS_CODES[get(rec, 'status').toUpperCase()];
    const allocations = readAllocations(get(rec, 'allocations'));
    const replacedBy = opt(rec, 'replaced_by');
    const problems: string[] = [];
    if (!/^\d+$/.test(contactId)) problems.push(`contact_id "${contactId}" is not a number`);
    if (!issueDate) problems.push(`issue_date "${get(rec, 'issue_date')}" is not a date (YYYY-MM-DD)`);
    if (!status) problems.push(`status "${get(rec, 'status')}" is not I, C, V, or L`);
    if (!allocations) {
      problems.push(`allocations "${get(rec, 'allocations')}" is not a list of contribution_id:amount separated by semicolons`);
    } else if (new Set(allocations.map((a) => a.contributionId)).size !== allocations.length) {
      problems.push('allocations name the same contribution twice');
    }
    if (replacedBy !== null && status !== 'CANCELLED' && status !== 'VOID') {
      problems.push('only a cancelled or void receipt has replaced_by');
    }
    if (replacedBy === number) problems.push('replaced_by names the receipt itself');
    if (problems.length > 0) {
      problems.forEach(at);
      continue;
    }
    out.push({
      line: rec.line,
      receiptNumber: number,
      contributorId: String(Number(contactId)),
      issueDate: issueDate!,
      status: status!,
      recipientName: opt(rec, 'recipient'),
      nameOnReceipt: opt(rec, 'name_on_receipt'),
      address: readAddress(rec),
      replacedBy,
      allocations: allocations!,
    });
  }
  return out;
}

function readPeriods(t: CsvTable, r: FileReader): LegacyPeriod[] {
  const out: LegacyPeriod[] = [];
  for (const rec of t.records) {
    const id = Number(get(rec, 'period_id'));
    const kind = get(rec, 'kind').toUpperCase().replace(/[ -]/g, '_') as PeriodKind;
    const startsAt = etInstantFromLocal(get(rec, 'starts_on'));
    const lastDay = etInstantFromLocal(get(rec, 'ends_on'));
    const ridings = get(rec, 'riding_numbers')
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean)
      .map(Number);
    const problems: string[] = [];
    if (!Number.isInteger(id) || id < 1) problems.push(`period_id "${get(rec, 'period_id')}" is not an EO period id`);
    if (!get(rec, 'name')) problems.push('name is blank');
    if (!PERIOD_KINDS.includes(kind)) problems.push(`kind "${get(rec, 'kind')}" is not ${PERIOD_KINDS.join(', ')}`);
    if (!startsAt) problems.push(`starts_on "${get(rec, 'starts_on')}" is not a date`);
    if (!lastDay) problems.push(`ends_on "${get(rec, 'ends_on')}" is not a date`);
    if (ridings.some((n) => !Number.isInteger(n) || n < 1)) problems.push('riding_numbers is not a list of riding numbers');
    // ends_on is the period's last day; Cedar stores the instant it ends
    const endsAt = lastDay ? etInstantFromLocal(nextIsoDay(get(rec, 'ends_on'))) : null;
    if (startsAt && endsAt && endsAt <= startsAt) problems.push('ends_on is before starts_on');
    if (problems.length > 0) {
      problems.forEach((m) => r.error(rec.line, `period ${get(rec, 'period_id')}: ${m}`));
      continue;
    }
    out.push({ line: rec.line, id, name: get(rec, 'name'), kind, startsAt: startsAt!, endsAt: endsAt!, ridingNumbers: ridings });
  }
  return out;
}

function nextIsoDay(isoDate: string): string {
  const d = new Date(`${isoDate.trim().slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** The digits a receipt number ends with, which the GPO- sequence must stay
 *  above so that no number is ever reused. */
export function receiptNumberDigits(receiptNumber: string): number | null {
  const m = /(\d+)$/.exec(receiptNumber);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Read and check an extract. Checks that need only the files happen here;
 * checks against what Cedar already holds (periods, contestants, records
 * imported by an earlier run) are in `planCivicrmImport`.
 */
export function readCivicrmExtract(files: ExtractFiles): ReadExtractResult {
  const errors: LegacyProblem[] = [];
  const warnings: LegacyProblem[] = [];
  const readers = {
    contributors: new FileReader('contributors.csv', errors),
    contributions: new FileReader('contributions.csv', errors),
    receipts: new FileReader('receipts.csv', errors),
    periods: new FileReader('periods.csv', errors),
  };
  const warnIn = (file: string) => (line: number, message: string) => warnings.push({ file, line, message });

  const ct = readers.contributors.table(files.contributors, COLUMNS.contributors);
  const cn = readers.contributions.table(files.contributions, COLUMNS.contributions);
  const rc = readers.receipts.table(files.receipts, COLUMNS.receipts);
  const pd = readers.periods.table(files.periods, COLUMNS.periods);

  const extract: LegacyExtract = {
    contributors: ct ? readContributors(ct, readers.contributors, warnIn('contributors.csv')) : [],
    contributions: cn ? readContributions(cn, readers.contributions) : [],
    receipts: rc ? readReceipts(rc, readers.receipts) : [],
    periods: pd ? readPeriods(pd, readers.periods) : [],
  };

  // --- cross-file checks ----------------------------------------------------
  const contributors = new Map(extract.contributors.map((c) => [c.contributorId, c]));
  const contributions = new Map(extract.contributions.map((c) => [c.contributionId, c]));
  const receipts = new Map(extract.receipts.map((r) => [r.receiptNumber, r]));
  const contributionErr = (c: LegacyContribution, m: string) =>
    errors.push({ file: 'contributions.csv', line: c.line, message: `contribution ${c.contributionId}: ${m}` });
  const receiptErr = (r: LegacyReceipt, m: string) =>
    errors.push({ file: 'receipts.csv', line: r.line, message: `receipt ${r.receiptNumber}: ${m}` });
  const receiptWarn = (r: LegacyReceipt, m: string) =>
    warnings.push({ file: 'receipts.csv', line: r.line, message: `receipt ${r.receiptNumber}: ${m}` });

  for (const c of extract.contributions) {
    if (!contributors.has(c.contributorId)) contributionErr(c, `contact ${c.contributorId} is not in contributors.csv`);
  }

  const liveAllocated = new Map<string, number>();
  const replacedByTargets = new Map<string, string>();
  for (const r of extract.receipts) {
    if (!contributors.has(r.contributorId)) receiptErr(r, `contact ${r.contributorId} is not in contributors.csv`);
    const covered: LegacyContribution[] = [];
    for (const a of r.allocations) {
      const c = contributions.get(a.contributionId);
      if (!c) {
        receiptErr(r, `contribution ${a.contributionId} is not in contributions.csv`);
        continue;
      }
      covered.push(c);
      const eligible = c.amountCents - c.nonDeductibleCents;
      const amount = a.amountCents ?? eligible;
      if (amount > eligible) {
        receiptErr(r, `receipts ${amount / 100} of contribution ${c.contributionId}, whose eligible amount is ${eligible / 100}`);
      }
      if (r.status === 'ISSUED' || r.status === 'LOST') {
        liveAllocated.set(c.contributionId, (liveAllocated.get(c.contributionId) ?? 0) + amount);
        if (c.status === 'REFUNDED') receiptWarn(r, `is still live, but contribution ${c.contributionId} was refunded`);
      }
    }
    if (covered.length > 0) {
      const first = covered[0]!;
      const differs = covered.some(
        (c) =>
          c.periodId !== first.periodId ||
          c.entityKind !== first.entityKind ||
          c.ridingNumber !== first.ridingNumber ||
          c.leadershipContestant !== first.leadershipContestant,
      );
      if (differs) receiptErr(r, 'covers contributions to different periods, entities, ridings, or contestants');
      if (covered.some((c) => c.contributorId !== r.contributorId)) {
        receiptWarn(r, `covers a contribution from a different contact than ${r.contributorId}; kept under the receipt's contact`);
      }
    }
    const contributor = contributors.get(r.contributorId);
    if (!addressComplete(r.address ?? contributor?.address ?? null)) {
      receiptWarn(r, 'has no complete address (street, city, postal code); kept with what there is');
    }
    if (r.replacedBy !== null) {
      const target = receipts.get(r.replacedBy);
      if (!target) receiptErr(r, `replaced_by ${r.replacedBy} is not in receipts.csv`);
      const other = replacedByTargets.get(r.replacedBy);
      if (other) receiptErr(r, `replaced_by ${r.replacedBy} already replaces receipt ${other}`);
      replacedByTargets.set(r.replacedBy, r.receiptNumber);
    }
  }
  for (const [cid, allocated] of liveAllocated) {
    const c = contributions.get(cid)!;
    const eligible = c.amountCents - c.nonDeductibleCents;
    if (allocated > eligible) {
      contributionErr(
        c,
        `issued and lost receipts together cover ${allocated / 100}, more than its eligible amount of ${eligible / 100}`,
      );
    }
  }
  if (replacementCycle(extract.receipts)) {
    errors.push({ file: 'receipts.csv', line: 0, message: 'replaced_by forms a loop' });
  }

  const receipted = new Set(extract.receipts.flatMap((r) => r.allocations.map((a) => a.contributionId)));
  for (const c of extract.contributions) {
    if (c.status === 'ACTIVE' && c.amountCents > c.nonDeductibleCents && !receipted.has(c.contributionId)) {
      warnings.push({
        file: 'contributions.csv',
        line: c.line,
        message: `contribution ${c.contributionId} has no receipt in receipts.csv`,
      });
    }
  }
  const periodIds = new Set<number>();
  for (const p of extract.periods) {
    if (periodIds.has(p.id)) errors.push({ file: 'periods.csv', line: p.line, message: `period ${p.id} appears more than once` });
    periodIds.add(p.id);
  }

  return { extract, errors, warnings };
}

function replacementCycle(receipts: readonly LegacyReceipt[]): boolean {
  const next = new Map(receipts.filter((r) => r.replacedBy).map((r) => [r.receiptNumber, r.replacedBy!]));
  for (const start of next.keys()) {
    const seen = new Set<string>([start]);
    let at = next.get(start);
    while (at !== undefined) {
      if (seen.has(at)) return true;
      seen.add(at);
      at = next.get(at);
    }
  }
  return false;
}

/** Receipts ordered so each comes after the one it replaced, so a
 *  replacement can name the receipt it was reissued from. */
export function receiptsInReplacementOrder(receipts: readonly LegacyReceipt[]): LegacyReceipt[] {
  const replaces = new Map<string, string>();
  for (const r of receipts) if (r.replacedBy) replaces.set(r.replacedBy, r.receiptNumber);
  const depth = (n: string): number => {
    let d = 0;
    let at = replaces.get(n);
    while (at !== undefined && d <= receipts.length) {
      d += 1;
      at = replaces.get(at);
    }
    return d;
  };
  return receipts
    .map((r, i) => ({ r, i, d: depth(r.receiptNumber) }))
    .sort((a, b) => a.d - b.d || a.i - b.i)
    .map((x) => x.r);
}
