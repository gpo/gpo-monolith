/**
 * Thin client for the tax-receipts API. In dev, Vite proxies `/api/*` to the
 * Fastify server (see vite.config.ts); in production the two are served from
 * the same origin.
 */
const BASE = '/api';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    credentials: 'include',
    ...init,
    // Only claim a JSON body when one is actually being sent — Fastify's
    // default JSON body parser 400s ("Body cannot be empty when
    // content-type is set to 'application/json'") on a bodyless request
    // (e.g. POST /refresh, POST /logout) that still carries this header.
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
  });
  const body = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    throw new ApiError(res.status, (body as { error?: string })?.error ?? res.statusText);
  }
  return body as T;
}

export interface Health {
  status: 'ok';
  service: string;
  time: string;
  db: 'up' | 'down';
}

export interface Me {
  id: string;
  name: string;
  email: string;
  /** role key, e.g. "party_cfo" */
  role: string;
  roleName: string;
  /** permission keys held through the role (auth/permissions.ts) */
  permissions: string[];
  allRidings: boolean;
  ridingGrants: number[];
  can: {
    issueReceipts: boolean;
    sendDonorPrechecks: boolean;
    administerKillSwitch: boolean;
    /** list, view, and download entity reports (entityReport.read; EO row 66) */
    viewEntityReports: boolean;
    generateEntityReports: boolean;
    shareEntityReports: boolean;
    prepareRtdFilings: boolean;
    sendRtdFilings: boolean;
    fileEOForms: boolean;
    /** enter payments, and fix how a manual payment was keyed */
    enterPayments: boolean;
    /** take a card payment through Stripe (payment.charge, #183) */
    chargeCards: boolean;
    /** read raw Stripe responses and webhooks (stripeRecords.read) */
    readStripeRecords: boolean;
    /** edit a contribution's details (contribution.edit) */
    editContributions: boolean;
    /** add contributors (contact.manage) */
    addContacts: boolean;
    /** edit contributors (contact.manage) */
    editContacts: boolean;
    correctContributions: boolean;
    correctReceipts: boolean;
    administerUsers: boolean;
    /** periods, limits, holidays, ridings, contestants, receipts, emails (settings.administer) */
    administerSettings: boolean;
    /** record the legal names receipts print for associations and campaigns (recipientNames.manage, #185) */
    manageRecipientNames: boolean;
    /** sysadmin-only functions: Qomon, dev tools (system.manage) */
    manageSystem: boolean;
    /** read every record, including the change log's who-did-what (records.readAll) */
    readAllRecords: boolean;
  };
}

/** Who a contribution is directed to (EntityKind in @gpo/tax-receipts-core). */
export type EntityKindKey = 'PARTY' | 'CA' | 'CAMPAIGN' | 'LEADERSHIP';

export interface ContributionListRow {
  id: string;
  /** null for manual and legacy-imported payments */
  qomonTransactionId: string | null;
  source: string;
  contactName: string;
  contactEmail: string | null;
  amountCents: number;
  currency: string;
  acceptedAt: string;
  paymentState: string;
  periodId: number | null;
  ridingNumber: number | null;
  entityKind: string | null;
  leadershipContestantName: string | null;
  receivedBy: string | null;
  /** derived: received by GPO for another entity (EO evaluation row 26) */
  agencyContribution: boolean | null;
  sourceCode: string | null;
  nonDeductibleCents: number | null;
  hasReceipt: boolean;
  /** a receipt on it is LOST (EO status L; still valid) */
  hasLostReceipt: boolean;
  openValidationCount: number;
  lastSyncedAt: string | null;
}

export interface ContributionListPage {
  data: ContributionListRow[];
  nextCursor: string | null;
}

export interface ContributionListFilters {
  periodId?: number;
  ridingNumber?: number;
  entityKind?: string;
  receivedBy?: string;
  /** agency contributions only (true) or only the rest (false) */
  agency?: boolean;
  contactQuery?: string;
  minAmountCents?: number;
  maxAmountCents?: number;
  acceptedFrom?: string; // ISO date
  acceptedTo?: string;
  hasOpenValidation?: boolean;
  ruleRef?: string;
  hasReceipt?: boolean;
  cursor?: string;
}

function filtersToQuery(filters: object): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters as Record<string, unknown>)) {
    if (value === undefined || value === '') continue;
    params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

export interface ContributionDetail {
  id: string;
  status: string;
  supersedesId: string | null;
  contact: {
    id: string;
    name: string;
    email: string | null;
    address: { line1: string; city: string; province: string; postalCode: string; country: string } | null;
    contributorType: 'INDIVIDUAL';
    /** the contributor id on EO filings, assigned once and never changed */
    contributorId: string;
    /** null for a tool-owned contact (D13) */
    qomonContactId: string | null;
  };
  amountCents: number;
  acceptedAt: string;
  note: string | null;
  /** the money event behind this contribution */
  payment: {
    id: string;
    /** who paid; on a split payment, not necessarily this contribution's donor */
    contactId: string;
    contactName: string;
    source: string;
    method: string;
    state: string;
    amountCents: number;
    currency: string;
    receivedAt: string;
    externalRef: string | null;
    payerName: string | null;
    note: string | null;
    /** what no ACTIVE contribution on this payment covers yet */
    unattributedCents: number;
    /** every ACTIVE contribution on this payment, this one included (EO evaluation row 28) */
    contributions: Array<{
      id: string;
      contactName: string;
      amountCents: number;
      periodId: number | null;
      entityKind: string | null;
      ridingNumber: number | null;
      leadershipContestantName: string | null;
      receivedBy: string | null;
      agencyContribution: boolean | null;
    }>;
  };
  /** import provenance; null for manual and legacy-imported payments */
  qomon: {
    transactionId: string;
    bundleId: string | null;
    paymentMethodKind: string | null;
    codeCampaign: string | null;
    firstSeenAt: string;
    lastSyncedAt: string | null;
    deletedInQomonAt: string | null;
  } | null;
  metadata: {
    periodId: number;
    ridingNumber: number | null;
    entityKind: string;
    leadershipContestantId: string | null;
    leadershipContestantName: string | null;
    receivedBy: string;
    /** derived: received by GPO for another entity (EO evaluation row 26) */
    agencyContribution: boolean;
    goodsServices: boolean;
    nonDeductibleCents: number;
    processedDate: string | null;
    sourceCode: string;
    exceptionReason: string | null;
    /** what a receipt for it prints as its recipient (#185), or null with
     *  `recipientMissing` naming the legal name Cedar doesn't have */
    recipientName: string | null;
    recipientMissing: string | null;
  } | null;
  allocations: Array<{
    id: string;
    amountCents: number;
    receipt: {
      id: string;
      receiptNumber: string;
      status: string;
      issueDate: string;
      /** the recipient it printed; null on one issued before it was recorded */
      recipientName: string | null;
      /** a cancelled receipt's documents (EO row 62, #187); null unless cancelled */
      cancellation: {
        /** the stamped CANCELLED copy exists */
        hasCancelledCopy: boolean;
        /** the newest Notice of Cancellation, if one was generated */
        notice: { id: string; reasonCategory: CancellationReason; createdAt: string } | null;
        /** the latest email of the notice to the donor, if any */
        email: { status: string; toAddress: string; queuedAt: string; simulated: boolean } | null;
      } | null;
    };
  }>;
  rtdInclusions: Array<{ id: string; rtdFilingId: string; amountCents: number; aggregateAfterCents: number }>;
  workItems: Array<{
    id: string;
    kind: string;
    ruleRef: string | null;
    status: string;
    openedAt: string;
    closedAt: string | null;
    resolutionNote: string | null;
  }>;
  changeLog: Array<{
    id: string;
    subjectType: string;
    actorUserId: string | null;
    actorName: string | null;
    reason: string;
    before: unknown;
    after: unknown;
    at: string;
    correlationId: string;
  }>;
}

// --- corrections (corrections.md; api/src/corrections) ----------------------

export interface CorrectionPart {
  amountCents: number;
  contactId?: string;
  entityKind?: EntityKindKey;
  ridingNumber?: number | null;
  leadershipContestantId?: string | null;
  nonDeductibleCents?: number;
}

interface CorrectionCommon {
  reason: string;
}

export type CorrectionRequest =
  | (CorrectionCommon & {
      action: 'CORRECT_AMOUNT';
      contributionId: string;
      amountCents: number;
      nonDeductibleCents?: number;
      paymentAmountCents?: number;
    })
  | (CorrectionCommon & { action: 'MOVE'; contributionIds: string[]; toContactId: string })
  | (CorrectionCommon & { action: 'SPLIT_CONTRIBUTION'; contributionId: string; parts: CorrectionPart[] })
  | (CorrectionCommon & { action: 'REALLOCATE'; contributionId: string; parts: CorrectionPart[] })
  | (CorrectionCommon & { action: 'REFUND'; contributionIds?: string[]; paymentId?: string })
  | (CorrectionCommon & { action: 'MERGE_CONTACTS'; survivorId: string; mergedAwayId: string; evidence?: string });

export interface CorrectionPlan {
  action: string;
  changes: Array<{
    contributionId: string;
    kind: 'supersede' | 'refund';
    before: { contactName: string; amountCents: number; entityKind: string; ridingNumber: number | null };
    replacements: Array<{
      ref: string;
      contactName: string;
      amountCents: number;
      entityKind: string;
      ridingNumber: number | null;
      nonDeductibleCents: number;
    }>;
  }>;
  payments: Array<{ paymentId: string; amountBeforeCents: number; amountAfterCents: number; stateBefore: string; stateAfter: string }>;
  cancelReceipts: Array<{ receiptId: string; receiptNumber: string; contactName: string; totalAmountCents: number; hasPdf: boolean }>;
  issueReceipts: Array<{
    key: string;
    contactName: string;
    entityKind: string;
    ridingNumber: number | null;
    totalAmountCents: number;
    replacesReceiptNumber: string | null;
    /** what the new receipt prints as its recipient (#185); null when Cedar
     *  has no legal name for it, which is also a blocker */
    recipientName: string | null;
  }>;
  owedToEo: Array<{ kind: 'DC1A' | 'RETURN_NOTE'; description: string }>;
  dirtyReports: Array<{ entityReportId: string; kind: string; periodId: number; filed: boolean }>;
  followUps: string[];
  blockers: string[];
}

export interface CorrectionResult {
  correlationId: string;
  supersededContributionIds: string[];
  refundedContributionIds: string[];
  createdContributionIds: string[];
  cancelledReceiptIds: string[];
  issuedReceipts: Array<{ id: string; receiptNumber: string; contactId: string; amountCents: number }>;
  owedToEoWorkItemIds: string[];
  followUps: string[];
  validationFailures: string[];
}

export interface ContactHit {
  id: string;
  name: string;
  email: string | null;
  qomonContactId: string | null;
  mergedIntoId?: string | null;
  formattedAddress?: FormattedAddress | null;
}

export interface FormattedAddress {
  line1: string;
  city: string;
  province: string;
  postalCode: string;
  country: string;
}

/** A mailing address in Qomon's shape, which is how contacts store it. */
export interface ContactAddress {
  housenumber: string | null;
  street: string;
  city: string;
  /** province or state, e.g. "ON" */
  state: string;
  postalcode: string;
  country: string;
}

/** Qomon's read-only copy of a contributor (#159): Cedar saves first, then
 *  copies to Qomon when it is enabled. */
export interface QomonCopyStatus {
  state: 'PENDING' | 'SENT' | 'FAILED';
  lastError: string | null;
  sentAt: string | null;
}

export interface ContactRecord {
  id: string;
  name: string;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  contributorType: 'INDIVIDUAL';
  /** the contributor id on EO filings, assigned once and never changed */
  contributorId: string;
  address: ContactAddress | null;
  formattedAddress: FormattedAddress | null;
  /** the Qomon contact holding this contributor's copy */
  qomonContactId: string | null;
  /** null for a contributor imported from Qomon before copies were tracked */
  qomonCopy: QomonCopyStatus | null;
  mergedIntoId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ContactDetail extends ContactRecord {
  /** false once merged into another contributor */
  editable: boolean;
  contributions: Array<{
    id: string;
    amountCents: number;
    acceptedAt: string;
    status: string;
    periodId: number | null;
    entityKind: string | null;
    ridingNumber: number | null;
    goodsServices: boolean;
    receivedBy: string;
    leadershipContestantId: string | null;
    /** what a new receipt could still cover */
    remainingCents: number;
    /** every receipt that has covered it; status is as shown on screen (ISSUED, LOST, CANCELLED, VOID) */
    receipts: Array<{ id: string; receiptNumber: string; status: string }>;
  }>;
  changeLog: Array<{
    id: string;
    actorUserId: string | null;
    actorName: string | null;
    reason: string;
    before: unknown;
    after: unknown;
    at: string;
    correlationId: string;
  }>;
}

export interface ContactInput {
  reason: string;
  firstName: string;
  lastName: string;
  email: string | null;
  address: ContactAddress | null;
}

export interface NewContactInput extends ContactInput {
  /** confirms a likely duplicate (409) is a different person */
  allowDuplicate?: boolean;
}

export interface ReallocationProposal {
  contributionId: string;
  year: number;
  amountCents: number;
  overLimitBucket: { bucket: string; limitCents: number; aggregateCents: number; overageCents: number } | null;
  options: Array<{
    entityKind: EntityKindKey;
    ridingNumber: number | null;
    needsRiding: boolean;
    headroomCents: number;
    moveCents: number;
  }>;
}

export interface ReprintInput {
  kind: 'LOST_COPY' | 'CORRECTED';
  reason: string;
  correctedName?: string;
}

// --- manual entry (D12; api/src/payments) -----------------------------------

export type PaymentMethodKey = 'CARD' | 'CHEQUE' | 'CASH' | 'PAD' | 'EFT' | 'IN_KIND' | 'OTHER';

/** Only the fields the operator chose; the server derives the rest from the date. */
export interface DescriptiveOverrides {
  period_id?: number;
  riding_number?: number | null;
  entity_kind?: EntityKindKey;
  leadership_contestant_id?: string | null;
  received_by?: 'GPO' | 'ENTITY';
  goods_services?: boolean;
  non_deductible_cents?: number;
  source_code?: string;
}

export interface ContributionEntryInput {
  amountCents: number;
  contactId?: string;
  acceptedAt?: string;
  note?: string | null;
  descriptive?: DescriptiveOverrides;
}

export interface NewPaymentInput {
  reason: string;
  contactId: string;
  amountCents: number;
  receivedAt: string;
  method: PaymentMethodKey;
  payerName?: string | null;
  externalRef?: string | null;
  note?: string | null;
  contributions?: ContributionEntryInput[];
}

export interface IntakeFlag {
  field: string;
  reason: string;
}

export interface IntakePreview {
  descriptive: { period_id: number; riding_number: number | null; entity_kind: string; received_by: string } | null;
  flags: IntakeFlag[];
}

/** Fixes to how a manual payment was keyed; the amount and donor change through a correction. */
export interface PaymentEditInput {
  reason: string;
  receivedAt: string;
  method: PaymentMethodKey;
  externalRef: string | null;
  payerName: string | null;
  note: string | null;
}

export interface PaymentSummary {
  id: string;
  contactId: string;
  contactName: string;
  amountCents: number;
  receivedAt: string;
  method: PaymentMethodKey;
  state: string;
  source: string;
  externalRef: string | null;
  attributedCents: number;
  unattributedCents: number;
  contributions: Array<{ id: string; contactName: string; amountCents: number; status: string }>;
}

export interface IssueReceiptInput {
  reason: string;
  amountCents?: number;
  delivery?: 'EMAIL' | 'MAIL';
}

export interface IssueCombinedReceiptInput {
  contributionIds: string[];
  reason: string;
  delivery?: 'EMAIL' | 'MAIL';
}

export interface IssuedReceipt {
  id: string;
  receiptNumber: string;
  amountCents: number;
  pdfArtifactId: string;
}

export interface MetadataEditInput {
  reason: string;
  periodId: number;
  ridingNumber: number | null;
  entityKind: string;
  leadershipContestantId: string | null;
  receivedBy: string;
  goodsServices: boolean;
  nonDeductibleCents: number;
  processedDate: string | null;
  sourceCode: string;
  exceptionReason: string | null;
  externalRef: string | null;
}

export interface WorkItemRow {
  id: string;
  kind: string;
  subjectType: string;
  subjectId: string;
  contactId: string | null;
  contactName: string | null;
  ruleRef: string | null;
  dueAt: string | null;
  status: string;
  assigneeUserId: string | null;
  resolutionNote: string | null;
  openedAt: string;
  closedAt: string | null;
}

export interface WorkItemListPage {
  data: WorkItemRow[];
  nextCursor: string | null;
}

export interface SpaceDashboardRow {
  periodId: number;
  ridingNumber: number | null;
  entityKind: string;
  stage: string;
  stageOwner: string | null;
  contributionCount: number;
  openWorkItemCount: number;
}

export interface SpaceIssuanceBlocker {
  workItemId: string;
  contributionId: string;
  contactId: string | null;
  contactName: string | null;
  kind: string;
  ruleRef: string | null;
}

/** One receipt the run would issue. */
export interface SpaceIssuanceLine {
  contributionId: string;
  /** every contribution the receipt carries: several when combined per donor */
  contributionIds: string[];
  contactId: string;
  contactName: string;
  amountCents: number;
  delivery: 'EMAIL' | 'MAIL';
}

export interface SpaceIssuanceTotals {
  receiptCount: number;
  amountCents: number;
  emailCount: number;
  mailCount: number;
}

export interface SpaceIssuancePreview {
  blocked: boolean;
  blockers: SpaceIssuanceBlocker[];
  lines: SpaceIssuanceLine[];
  totals: SpaceIssuanceTotals;
  /** what every receipt in the space prints as its recipient (#185); null
   *  for leadership (each names its contestant) or when a name is missing */
  recipientName: string | null;
  /** the legal name Cedar is missing, which blocks the space */
  recipientMissing: string | null;
}

export interface SpaceIssuanceRowResult {
  contributionId: string;
  contributionIds: string[];
  ok: boolean;
  receiptId?: string;
  receiptNumber?: string;
  amountCents?: number;
  error?: string;
}

export interface SpaceIssuanceResult {
  results: SpaceIssuanceRowResult[];
  succeeded: number;
  failed: number;
}

export interface IssueSpaceReceiptsInput {
  reason: string;
  delivery?: 'EMAIL' | 'MAIL';
  /** one combined receipt per donor rather than one per contribution */
  combinePerDonor?: boolean;
}

export interface SentDonorPrecheck {
  contactId: string;
  contactName: string;
  email: string;
  precheckSentAt: string;
  confirmationToken: string;
  confirmationTokenExpiresAt: string;
  emailMessageId: string | null;
}

export interface SkippedDonorPrecheck {
  contactId: string;
  contactName: string;
  reason: 'no-email-on-file';
}

export interface SendDonorPrechecksResult {
  sent: SentDonorPrecheck[];
  skipped: SkippedDonorPrecheck[];
}

export interface SpaceDeliverySummary {
  issuedCount: number;
  deliveredCount: number;
  email: { readyToQueue: number; queued: number; sent: number; delivered: number };
  mail: { readyToPrint: number; printed: number; mailed: number };
  printBatches: Array<{ id: string; receiptCount: number; createdAt: string; mailedAt: string | null }>;
  problems: Array<{ receiptId: string; receiptNumber: string; contactName: string; workItemId: string; detail: string | null }>;
  stage: string;
}

export interface QueueReceiptEmailsResult {
  queued: Array<{ receiptId: string; receiptNumber: string; emailMessageId: string; toAddress: string }>;
  movedToMail: Array<{ receiptId: string; receiptNumber: string; contactName: string }>;
}

export interface MarkPrintBatchMailedResult {
  deliveredCount: number;
  skipped: Array<{ receiptId: string; receiptNumber: string; status: string }>;
  closedWorkItemIds: string[];
}

export interface EmailLogRow {
  id: string;
  purpose: 'RECEIPT' | 'PRECHECK' | 'CANCELLATION' | 'PAYMENT_CONFIRMATION';
  status: string;
  statusDetail: string | null;
  simulated: boolean;
  toAddress: string;
  contactName: string;
  receiptId: string | null;
  receiptNumber: string | null;
  subject: string;
  attempts: number;
  queuedAt: string;
  sentAt: string | null;
  lastEventAt: string | null;
  provider: string | null;
  providerMessageId: string | null;
}

export interface EmailDetail extends Omit<EmailLogRow, 'lastEventAt'> {
  contactId: string;
  textBody: string;
  attachments: Array<{ artifactId: string; filename: string }>;
  events: Array<{ id: string; type: string; occurredAt: string; detail: string | null }>;
}

export interface EmailLogFilters {
  status?: string;
  purpose?: string;
  simulated?: 'true' | 'false';
  q?: string;
  cursor?: string;
}

/** Receipt rendering settings (api/src/receipts/settings.ts) */
export type ReceiptLayout = 'LEGACY' | 'CONTRIBUTOR_TYPE';

/** Why a receipt was cancelled, as EO's sample Notice of Cancellation lists
 *  the reasons (#187). */
export type CancellationReason = 'INELIGIBLE_SOURCE' | 'OVER_CONTRIBUTION' | 'CORRECTION' | 'LOST_ORIGINAL' | 'OTHER';

export const CANCELLATION_REASON_LABELS: Record<CancellationReason, string> = {
  INELIGIBLE_SOURCE: 'Contribution from an ineligible source',
  OVER_CONTRIBUTION: 'Over-contribution',
  CORRECTION: 'Correction to the original receipt',
  LOST_ORIGINAL: 'Lost original receipt',
  OTHER: 'Other',
};

export interface CancellationNoticeDraft {
  facts: {
    receiptId: string;
    receiptNumber: string;
    contributorName: string;
    contributorEmail: string | null;
    contributorAddress: string[];
    issuingEntity: string;
    amountCents: number;
    form: string;
    acceptedFrom: string;
    acceptedThrough: string;
    issueDate: string;
    replacementReceiptNumber: string | null;
  };
  signatory: { name: string; phone: string };
  notices: Array<{
    id: string;
    reasonCategory: CancellationReason;
    explanation: string;
    refundChequeEnclosed: boolean;
    replacementReceiptEnclosed: boolean;
    replacementReceiptNumber: string | null;
    signedByName: string;
    signedOn: string;
    createdAt: string;
  }>;
}

export interface GenerateCancellationNoticeInput {
  reasonCategory: CancellationReason;
  explanation: string;
  refundChequeEnclosed: boolean;
  replacementReceiptEnclosed: boolean;
  reason: string;
}

export interface ReceiptSettings {
  receiptLayout: ReceiptLayout;
  /** the party CFO who signs every Notice of Cancellation (#187) */
  partyCfoName: string;
  partyCfoPhone: string;
  updatedByUserId: string | null;
  updatedAt: string | null;
}

/** The party-level Qomon space (api/src/qomon/settings.ts); the key is
 *  write-only, so only whether one is on file comes back. */
export interface QomonSettings {
  enabled: boolean;
  apiBase: string;
  apiKeySet: boolean;
  updatedByUserId: string | null;
  updatedAt: string | null;
}

export interface QomonSettingsInput {
  enabled?: boolean;
  apiBase?: string;
  apiKey?: string;
  reason: string;
}

export interface EmailDeliverySettings {
  provider: string;
  liveSendingAllowed: boolean;
  liveSendingEnabled: boolean;
  mode: 'live' | 'simulated';
  updatedByUserId: string | null;
  updatedAt: string | null;
}

export interface DispatchResult {
  mode: 'live' | 'simulated';
  sent: number;
  retrying: number;
  failed: number;
  heldByKillSwitch: boolean;
  dailyLimitReached: boolean;
}

export interface DonorPrecheckAddress {
  line1: string;
  line2?: string;
  city: string;
  province: string;
  postalCode: string;
  country?: string;
}

export interface ConfirmedDonorPrecheck {
  contactId: string;
  year: number;
  delivery: 'EMAIL' | 'MAIL';
  addressConfirmedAt: string;
  addressSnapshotId: string;
}

export interface OutstandingDonorPrecheck {
  contactId: string;
  contactName: string;
  email: string | null;
  year: number;
  precheckSentAt: string;
  confirmationToken: string;
  confirmationTokenExpiresAt: string;
}

export interface ChangeLogRow {
  id: string;
  subjectType: string;
  subjectId: string;
  actorUserId: string | null;
  actorName: string | null;
  reason: string;
  before: unknown;
  after: unknown;
  at: string;
  correlationId: string;
}

export interface ChangeLogFilters {
  subjectType?: string;
  subjectId?: string;
  actorUserId?: string;
  correlationId?: string;
  dateFrom?: string;
  dateTo?: string;
  cursor?: string;
}

export interface PeriodRow {
  id: number;
  name: string;
  kind: string;
  ridingNumbers: number[];
  startsAt: string;
  endsAt: string;
}

export interface ContributionLimitRow {
  id: string;
  year: number;
  bucket: string;
  amountCents: number;
  notes: string | null;
}

export interface BusinessDayCalendarRow {
  year: number;
  holidays: string[];
}

export interface ContactFetchFailure {
  qomonTransactionId: string;
  qomonContactId: number;
  message: string;
}

export interface SweepResult {
  mode: 'incremental' | 'full';
  pulled: number;
  created: number;
  backfilled: number;
  changedInQomon: number;
  unchanged: number;
  syncIncidents: number;
  hasMore: boolean;
  contactFetchFailures: ContactFetchFailure[];
}

export interface RidingRow {
  ridingNumber: number;
  name: string;
  qomonApiBase: string | null;
  active: boolean;
  qomonApiKeySet: boolean;
  updatedAt: string;
}

/** A leadership contestant (EO evaluation row 25; api/src/leadership). */
export interface RecipientNames {
  associations: Array<{ ridingNumber: number; ridingName: string | null; name: string | null; updatedAt: string | null }>;
  campaigns: Array<{
    periodId: number;
    periodName: string;
    ridingNumber: number;
    ridingName: string | null;
    name: string;
    updatedAt: string;
  }>;
}

export interface LeadershipContestantRow {
  id: string;
  name: string;
  contestName: string;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RidingImportRow {
  ridingNumber: number;
  name: string;
  qomonApiKey?: string;
  qomonApiBase?: string | null;
  active?: boolean;
}

export interface RidingImportResult {
  imported: number;
  created: number;
  updated: number;
  data: RidingRow[];
}

export interface EntityReportSummaryRow {
  id: string;
  kind: 'ALL' | 'S2P2';
  periodId: number;
  ridingNumber: number | null;
  entityKind: EntityKindKey | null;
  generatedAt: string;
  sentToCfoAt: string | null;
  artifactId: string | null;
  rowCount: number;
  /** null = combined report, not drift-checked (ticket 4.5). */
  dirty: boolean | null;
}

export interface RowFieldDiff {
  field: string;
  before: string | number;
  after: string | number;
}

export interface ReportRow {
  [key: string]: string | number;
}

export interface RowDiff {
  key: string;
  before: ReportRow;
  after: ReportRow;
  fields: RowFieldDiff[];
}

export interface EntityReportDrift {
  status: 'clean' | 'dirty' | 'blocked' | 'not-checked';
  diff: { changed: RowDiff[]; added: ReportRow[]; removed: ReportRow[] } | null;
}

export interface EntityReportDetail {
  report: {
    id: string;
    kind: 'ALL' | 'S2P2';
    periodId: number;
    ridingNumber: number | null;
    entityKind: EntityKindKey | null;
    generatedAt: string;
    sentToCfoAt: string | null;
    artifactId: string | null;
  };
  drift: EntityReportDrift;
}

export interface GenerateEntityReportInput {
  kind: 'ALL' | 'S2P2';
  entityKind: EntityKindKey;
  /** null for the party, leadership, or every riding's association or
   *  campaign (#189) */
  ridingNumber: number | null;
  reason: string;
}

export interface GeneratedEntityReportResult {
  entityReportId: string | null;
  artifactId: string | null;
  rowCount: number;
  csv: string | null;
}

export interface AdminUserRow {
  id: string;
  name: string;
  email: string;
  /** role key */
  role: string;
  roleName: string;
  active: boolean;
  isCfoDesignate: boolean;
  allRidings: boolean;
  ridingGrants: number[];
}

export interface RoleRow {
  key: string;
  name: string;
  description: string;
  builtIn: boolean;
  /** the system administrator role: no edits, no delete */
  locked: boolean;
  permissions: string[];
  userCount: number;
}

export interface PermissionRow {
  key: string;
  group: string;
  label: string;
  description: string;
}

export interface RoleInput {
  name: string;
  description: string;
  permissions: string[];
  reason: string;
}

export interface RtdFilingSummary {
  id: string;
  name: string;
  kind: 'INITIAL' | 'DC1A_AMENDMENT';
  format: 'CSV' | 'PIPE';
  generatedAt: string;
  submittedAt: string | null;
  submittedBy: string | null;
  artifactId: string | null;
  amendsFilingId: string | null;
  rowCount: number;
}

export interface RtdGateFinding {
  workItemId: string;
  ruleRef: string;
}

export interface RtdDraftRow {
  contributionId: string;
  contactId: string;
  contactFirstName: string;
  contactLastName: string;
  amountCents: number;
  acceptedAt: string;
  contributionYear: number;
  aggregateAfterCents: number;
  periodId: number;
  eoContributorId: string;
  dueDate: string;
  businessDaysRemaining: number;
  overdue: boolean;
  gateFindings: RtdGateFinding[];
}

export interface RtdDraft {
  year: number;
  asOf: string;
  rows: RtdDraftRow[];
}

export interface PrepareRtdFilingInput {
  year: number;
  contributionIds: string[];
  reason: string;
  cfoName: string;
  format?: 'CSV' | 'PIPE';
}

export interface PreparedRtdFiling {
  rtdFilingId: string;
  filingName: string;
  preparedCount: number;
  artifactId: string;
  sha256: string;
  byteSize: number;
}

export interface SentRtdFiling {
  rtdFilingId: string;
  submittedAt: string;
}

export interface SweepRun {
  id: string;
  status: 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'SUCCEEDED_WITH_WARNINGS' | 'FAILED';
  target: { kind: 'party' };
  mode: 'incremental' | 'full';
  triggerSource: 'MANUAL';
  requestedByUserId: string;
  createdAt: string;
  queuedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  result: SweepResult | null;
  error: string | null;
}

// ---- Card payments (virtual terminal, #183) ----

export interface CardPaymentConfig {
  enabled: boolean;
  /** "live", "test", or "fake" (no Stripe; Stripe's test card ids work) */
  mode: 'live' | 'test' | 'fake' | null;
  publishableKey: string | null;
}

export interface RoomFigures {
  bucket: string;
  /** null when no limit is configured for the bucket this year */
  limitCents: number | null;
  givenCents: number;
  roomCents: number | null;
}

export interface ChargeEntityOption {
  key: string;
  entityKind: EntityKindKey;
  ridingNumber: number | null;
  leadershipContestantId: string | null;
  label: string;
  periodId: number;
  periodName: string;
  monthlyAllowed: boolean;
  room: RoomFigures | null;
  monthlyCapCents: number | null;
}

export interface ChargeOptions {
  contact: {
    id: string;
    name: string;
    email: string | null;
    contributorId: string;
    formattedAddress: FormattedAddress | null;
    mergedIntoId: string | null;
  };
  year: number;
  options: ChargeEntityOption[];
  summary: Array<{ label: string; room: RoomFigures | null }>;
}

export type CardPaymentStatus = 'PENDING' | 'SUCCEEDED' | 'DECLINED' | 'FAILED' | 'ABANDONED';

export interface CardPaymentView {
  id: string;
  paymentId: string;
  status: CardPaymentStatus;
  frequency: 'ONE_TIME' | 'MONTHLY';
  processorMode: string;
  stripePaymentIntentId: string | null;
  stripeChargeId: string | null;
  cardholderName: string | null;
  cardholderMismatch: boolean;
  failureCode: string | null;
  declineCode: string | null;
  failureMessage: string | null;
  fraud: boolean;
  amountCents: number | null;
  createdAt: string;
  settledAt: string | null;
}

export interface CardFailure {
  type: string;
  code: string | null;
  declineCode: string | null;
  message: string;
  fraud: boolean;
}

export const api = {
  queuePartySweep: () => request<SweepRun>('/admin/sweeps', {
    method: 'POST', body: JSON.stringify({ target: { kind: 'party' }, mode: 'incremental' }),
  }),
  sweepRun: (id: string) => request<SweepRun>(`/admin/sweeps/${encodeURIComponent(id)}`),
  health: () => request<Health>('/health'),
  me: () => request<Me>('/auth/me'),
  login: (email: string, password: string) =>
    request<{ id: string; name: string; role: string }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),
  logout: () => request<{ ok: true }>('/auth/logout', { method: 'POST' }),
  updateProfile: (input: { name?: string; email?: string; currentPassword?: string }) =>
    request<{ name: string; email: string }>('/auth/profile', { method: 'PATCH', body: JSON.stringify(input) }),
  changePassword: (currentPassword: string, newPassword: string) =>
    request<{ ok: true; otherSessionsSignedOut: number }>('/auth/password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword }),
    }),
  killSwitch: () =>
    request<{ engaged: boolean; reason: string | null }>('/admin/kill-switch'),
  setKillSwitch: (engaged: boolean, reason: string) =>
    request<{ engaged: boolean; reason: string | null }>('/admin/kill-switch', {
      method: 'POST',
      body: JSON.stringify({ engaged, reason }),
    }),
  listContributions: (filters: ContributionListFilters = {}) =>
    request<ContributionListPage>(`/contributions${filtersToQuery(filters)}`),
  getContribution: (id: string) => request<ContributionDetail>(`/contributions/${id}`),
  bulkEditContributions: (input: {
    contributionIds: string[];
    reason: string;
    changes: Record<string, unknown>;
  }) =>
    request<{
      results: Array<{ contributionId: string; ok: boolean; error?: string }>;
      succeeded: number;
      failed: number;
    }>('/contributions/bulk-edit', { method: 'POST', body: JSON.stringify(input) }),
  editContributionMetadata: (id: string, input: MetadataEditInput) =>
    request<unknown>(`/contributions/${id}/metadata`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    }),
  issueReceipt: (contributionId: string, input: IssueReceiptInput) =>
    request<IssuedReceipt>(`/contributions/${contributionId}/receipts`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  issueCombinedReceipt: (input: IssueCombinedReceiptInput) =>
    request<IssuedReceipt>('/receipts', { method: 'POST', body: JSON.stringify(input) }),
  receiptPdfUrl: (receiptId: string) => `${BASE}/receipts/${receiptId}/pdf`,
  createPayment: (input: NewPaymentInput) =>
    request<{ paymentId: string; contributions: Array<{ id: string; amountCents: number; periodId: number | null; flags: IntakeFlag[] }> }>(
      '/payments',
      { method: 'POST', body: JSON.stringify(input) },
    ),
  addContributionToPayment: (paymentId: string, input: ContributionEntryInput & { reason: string }) =>
    request<{ contributionId: string; remainingCents: number; flags: IntakeFlag[] }>(
      `/payments/${paymentId}/contributions`,
      { method: 'POST', body: JSON.stringify(input) },
    ),
  getPayment: (paymentId: string) => request<PaymentSummary>(`/payments/${paymentId}`),
  editPayment: (paymentId: string, input: PaymentEditInput) =>
    request<{ id: string }>(`/payments/${paymentId}`, { method: 'PATCH', body: JSON.stringify(input) }),
  intakePreview: (q: { acceptedAt: string; ridingNumber?: number | null; sourceCode?: string; method?: PaymentMethodKey }) => {
    const params = new URLSearchParams({ acceptedAt: q.acceptedAt });
    if (q.ridingNumber != null) params.set('ridingNumber', String(q.ridingNumber));
    if (q.sourceCode) params.set('sourceCode', q.sourceCode);
    if (q.method) params.set('method', q.method);
    return request<IntakePreview>(`/intake-preview?${params.toString()}`);
  },
  searchContacts: (query: string) => request<{ data: ContactHit[] }>(`/contacts?query=${encodeURIComponent(query)}`),
  listContacts: (q: { query?: string; includeMerged?: boolean; limit?: number } = {}) => {
    const params = new URLSearchParams();
    if (q.query) params.set('query', q.query);
    if (q.includeMerged) params.set('includeMerged', 'true');
    params.set('limit', String(q.limit ?? 100));
    return request<{ data: ContactHit[] }>(`/contacts?${params.toString()}`);
  },
  contactSettings: () => request<{ qomonEnabled: boolean }>('/contacts/settings'),
  sendContactQomonCopy: (id: string) => request<ContactRecord>(`/contacts/${id}/qomon-copy`, { method: 'POST' }),
  qomonCopyBacklog: () =>
    request<{ qomonEnabled: boolean; pending: number; failed: number }>('/contacts/qomon-copy'),
  sendPendingQomonCopies: () =>
    request<{ attempted: number; sent: number; failed: number; failures: Array<{ contactId: string; contributorId: string; name: string; error: string }> }>(
      '/contacts/qomon-copy/send',
      { method: 'POST' },
    ),
  cardPaymentConfig: () => request<CardPaymentConfig>('/card-payments/config'),
  cardPaymentOptions: (contactId: string) => request<ChargeOptions>(`/contacts/${contactId}/card-payment-options`),
  startCardPayment: (input: { contactId: string; optionKey: string; amountCents: number; frequency: 'ONE_TIME' | 'MONTHLY' }) =>
    request<{ cardPayment: CardPaymentView; option: ChargeEntityOption }>('/card-payments', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  confirmCardPayment: (id: string, input: { paymentMethodId: string; cardholderName: string }) =>
    request<{ cardPayment: CardPaymentView; failure: CardFailure | null }>(`/card-payments/${id}/confirm`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  getCardPayment: (id: string) => request<CardPaymentView>(`/card-payments/${id}`),
  getContact: (id: string) => request<ContactDetail>(`/contacts/${id}`),
  createContact: (input: NewContactInput) =>
    request<ContactRecord>('/contacts', { method: 'POST', body: JSON.stringify(input) }),
  updateContact: (id: string, input: ContactInput) =>
    request<ContactRecord>(`/contacts/${id}`, { method: 'PATCH', body: JSON.stringify(input) }),
  previewCorrection: (body: CorrectionRequest) =>
    request<CorrectionPlan>('/corrections/preview', { method: 'POST', body: JSON.stringify(body) }),
  applyCorrection: (body: CorrectionRequest) =>
    request<CorrectionResult>('/corrections', { method: 'POST', body: JSON.stringify(body) }),
  reallocationProposal: (contributionId: string) =>
    request<ReallocationProposal>(`/contributions/${contributionId}/reallocation-proposal`),
  cancelReceipt: (receiptId: string, reason: string) =>
    request<{ receiptId: string }>(`/receipts/${receiptId}/cancel`, { method: 'POST', body: JSON.stringify({ reason }) }),
  reissueReceipt: (receiptId: string, input: { reason: string }) =>
    request<{ newReceiptNumber: string }>(`/receipts/${receiptId}/reissue`, { method: 'POST', body: JSON.stringify(input) }),
  reprintReceipt: (receiptId: string, input: ReprintInput) =>
    request<{ reprintId: string; kind: string }>(`/receipts/${receiptId}/reprint`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  cancelledCopyUrl: (receiptId: string) => `${BASE}/receipts/${receiptId}/cancelled-copy`,
  cancellationNoticeUrl: (receiptId: string) => `${BASE}/receipts/${receiptId}/cancellation-notice`,
  getCancellationNoticeDraft: (receiptId: string) =>
    request<CancellationNoticeDraft>(`/receipts/${receiptId}/cancellation-notice/draft`),
  generateCancellationNotice: (receiptId: string, input: GenerateCancellationNoticeInput) =>
    request<{ id: string; receiptId: string }>(`/receipts/${receiptId}/cancellation-notice`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  emailCancellationNotice: (receiptId: string, input: { reason: string; subject: string; body: string }) =>
    request<{ emailMessageId: string; toAddress: string }>(`/receipts/${receiptId}/cancellation-notice/email`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  reprintPdfUrl: (receiptId: string, reprintId: string) => `${BASE}/receipts/${receiptId}/reprints/${reprintId}/pdf`,
  listWorkItems: (filters: { kind?: string; status?: string; cursor?: string } = {}) => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(filters)) if (v) params.set(k, v);
    const qs = params.toString();
    return request<WorkItemListPage>(`/work-items${qs ? `?${qs}` : ''}`);
  },
  resolveWorkItem: (id: string, input: { reason: string; outcome: 'RESOLVED' | 'EXCEPTION' }) =>
    request<WorkItemRow>(`/work-items/${id}/resolve`, { method: 'POST', body: JSON.stringify(input) }),
  editWorkItemException: (id: string, input: { exceptionReason: string; reason: string }) =>
    request<WorkItemRow>(`/work-items/${id}/exception`, { method: 'PATCH', body: JSON.stringify(input) }),
  listSpaces: () => request<{ data: SpaceDashboardRow[] }>('/spaces'),
  previewSpaceIssuance: (periodId: number, entityKind: string, ridingNumber: number | null, combinePerDonor = false) => {
    const params = new URLSearchParams();
    if (ridingNumber !== null) params.set('ridingNumber', String(ridingNumber));
    if (combinePerDonor) params.set('combinePerDonor', 'true');
    const query = params.toString();
    return request<SpaceIssuancePreview>(`/spaces/${periodId}/${entityKind}/issuance-preview${query ? `?${query}` : ''}`);
  },
  issueSpaceReceipts: (
    periodId: number,
    entityKind: string,
    ridingNumber: number | null,
    input: IssueSpaceReceiptsInput,
  ) =>
    request<SpaceIssuanceResult>(
      `/spaces/${periodId}/${entityKind}/receipts${ridingNumber !== null ? `?ridingNumber=${ridingNumber}` : ''}`,
      { method: 'POST', body: JSON.stringify(input) },
    ),
  sendSpacePrecheck: (
    periodId: number,
    entityKind: string,
    ridingNumber: number | null,
    input: { reason: string; expiresInDays?: number; emailSubject?: string; emailBody?: string },
  ) =>
    request<SendDonorPrechecksResult>(
      `/spaces/${periodId}/${entityKind}/precheck${ridingNumber !== null ? `?ridingNumber=${ridingNumber}` : ''}`,
      { method: 'POST', body: JSON.stringify(input) },
    ),
  confirmDonorPrecheck: (token: string, input: { delivery: 'EMAIL' | 'MAIL'; address: DonorPrecheckAddress }) =>
    request<ConfirmedDonorPrecheck>(`/donor-precheck/${token}/confirm`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  listOutstandingDonorPrechecks: () =>
    request<{ data: OutstandingDonorPrecheck[] }>('/admin/donor-prechecks'),
  getSpaceDelivery: (periodId: number, entityKind: string, ridingNumber: number | null) =>
    request<SpaceDeliverySummary>(
      `/spaces/${periodId}/${entityKind}/delivery${ridingNumber !== null ? `?ridingNumber=${ridingNumber}` : ''}`,
    ),
  queueSpaceReceiptEmails: (
    periodId: number,
    entityKind: string,
    ridingNumber: number | null,
    input: { reason: string; subject: string; coverLetterBody: string },
  ) =>
    request<QueueReceiptEmailsResult>(
      `/spaces/${periodId}/${entityKind}/deliver/email${ridingNumber !== null ? `?ridingNumber=${ridingNumber}` : ''}`,
      { method: 'POST', body: JSON.stringify(input) },
    ),
  createPrintBatch: (
    periodId: number,
    entityKind: string,
    ridingNumber: number | null,
    input: { reason: string; coverLetterBody: string },
  ) =>
    request<{ printBatch: { id: string }; receiptCount: number }>(
      `/spaces/${periodId}/${entityKind}/print-batches${ridingNumber !== null ? `?ridingNumber=${ridingNumber}` : ''}`,
      { method: 'POST', body: JSON.stringify(input) },
    ),
  printBatchPdfUrl: (id: string) => `${BASE}/print-batches/${id}/pdf`,
  markPrintBatchMailed: (id: string, input: { reason: string; mailedOn?: string }) =>
    request<MarkPrintBatchMailedResult>(`/print-batches/${id}/mailed`, { method: 'POST', body: JSON.stringify(input) }),
  listEmails: (filters: EmailLogFilters = {}) => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(filters)) if (v) params.set(k, v);
    const qs = params.toString();
    return request<{ data: EmailLogRow[]; nextCursor: string | null }>(`/admin/emails${qs ? `?${qs}` : ''}`);
  },
  getEmail: (id: string) => request<EmailDetail>(`/admin/emails/${id}`),
  getReceiptSettings: () => request<ReceiptSettings>('/admin/receipt-settings'),
  setReceiptLayout: (receiptLayout: ReceiptLayout, reason: string) =>
    request<ReceiptSettings>('/admin/receipt-settings', {
      method: 'PUT',
      body: JSON.stringify({ receiptLayout, reason }),
    }),
  setPartyCfoSignatory: (input: { partyCfoName: string; partyCfoPhone: string; reason: string }) =>
    request<ReceiptSettings>('/admin/receipt-settings/party-cfo', { method: 'PUT', body: JSON.stringify(input) }),
  getQomonSettings: () => request<QomonSettings>('/admin/qomon-settings'),
  setQomonSettings: (input: QomonSettingsInput) =>
    request<QomonSettings>('/admin/qomon-settings', { method: 'PUT', body: JSON.stringify(input) }),
  getEmailSettings: () => request<EmailDeliverySettings>('/admin/email-settings'),
  setLiveSending: (liveSendingEnabled: boolean, reason: string) =>
    request<EmailDeliverySettings>('/admin/email-settings', {
      method: 'PUT',
      body: JSON.stringify({ liveSendingEnabled, reason }),
    }),
  dispatchEmails: () => request<DispatchResult>('/admin/emails/dispatch', { method: 'POST' }),
  simulateEmailEvent: (id: string, type: 'delivered' | 'bounced' | 'complained') =>
    request<{ applied: number }>(`/admin/emails/${id}/simulate`, { method: 'POST', body: JSON.stringify({ type }) }),
  listPeriods: () => request<{ data: PeriodRow[] }>('/admin/periods'),
  savePeriod: (id: number, input: Omit<PeriodRow, 'id'> & { reason: string }) =>
    request<{ period: PeriodRow; revalidation: unknown }>(`/admin/periods/${id}`, {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
  listContributionLimits: () => request<{ data: ContributionLimitRow[] }>('/admin/contribution-limits'),
  saveContributionLimit: (input: Omit<ContributionLimitRow, 'id'> & { reason: string }) =>
    request<ContributionLimitRow>('/admin/contribution-limits', { method: 'PUT', body: JSON.stringify(input) }),
  deleteContributionLimit: (id: string, reason: string) =>
    request<void>(`/admin/contribution-limits/${id}`, { method: 'DELETE', body: JSON.stringify({ reason }) }),
  listBusinessDayCalendars: () => request<{ data: BusinessDayCalendarRow[] }>('/admin/business-day-calendars'),
  saveBusinessDayCalendar: (year: number, holidays: string[]) =>
    request<BusinessDayCalendarRow>(`/admin/business-day-calendars/${year}`, {
      method: 'PUT',
      body: JSON.stringify({ holidays }),
    }),
  listUsers: () => request<{ data: AdminUserRow[] }>('/admin/users'),
  createUser: (input: {
    name: string;
    email: string;
    password: string;
    role: string;
    allRidings: boolean;
    ridingGrants: number[];
  }) =>
    request<{ id: string }>('/admin/users', { method: 'POST', body: JSON.stringify(input) }),
  updateUser: (
    id: string,
    input: Partial<
      Pick<AdminUserRow, 'name' | 'email' | 'role' | 'active' | 'allRidings' | 'ridingGrants' | 'isCfoDesignate'>
    > & { reason?: string },
  ) =>
    request<AdminUserRow>(`/admin/users/${id}`, { method: 'PATCH', body: JSON.stringify(input) }),
  resetUserPassword: (id: string, newPassword: string, reason: string) =>
    request<{ ok: true; sessionsSignedOut: number }>(`/admin/users/${id}/password`, {
      method: 'POST',
      body: JSON.stringify({ newPassword, reason }),
    }),
  listRoles: () => request<{ data: RoleRow[] }>('/admin/roles'),
  listPermissions: () => request<{ data: PermissionRow[] }>('/admin/permissions'),
  createRole: (input: RoleInput) =>
    request<RoleRow>('/admin/roles', { method: 'POST', body: JSON.stringify(input) }),
  updateRole: (key: string, input: Partial<RoleInput> & { reason: string }) =>
    request<RoleRow>(`/admin/roles/${key}`, { method: 'PATCH', body: JSON.stringify(input) }),
  deleteRole: (key: string, reason: string) =>
    request<void>(`/admin/roles/${key}`, { method: 'DELETE', body: JSON.stringify({ reason }) }),
  listChangeLog: (filters: ChangeLogFilters = {}) =>
    request<{ data: ChangeLogRow[]; nextCursor: string | null }>(
      `/change-log${filtersToQuery(filters)}`,
    ),
  changeLogExportUrl: (filters: Omit<ChangeLogFilters, 'cursor'> = {}) =>
    `${BASE}/change-log/export${filtersToQuery(filters)}`,
  syncSweep: (mode?: 'incremental' | 'full', ridingNumber?: number) =>
    request<SweepResult>('/internal/sync/sweep', {
      method: 'POST',
      body: JSON.stringify({ ...(mode ? { mode } : {}), ...(ridingNumber ? { ridingNumber } : {}) }),
    }),
  listRidings: () => request<{ data: RidingRow[] }>('/admin/ridings'),
  listRecipientNames: () => request<RecipientNames>('/admin/recipient-names'),
  setAssociationName: (ridingNumber: number, input: { name: string; reason: string }) =>
    request<{ ridingNumber: number; name: string }>(`/admin/recipient-names/associations/${ridingNumber}`, {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
  setCampaignName: (periodId: number, ridingNumber: number, input: { name: string; reason: string }) =>
    request<{ periodId: number; ridingNumber: number; name: string }>(
      `/admin/recipient-names/campaigns/${periodId}/${ridingNumber}`,
      { method: 'PUT', body: JSON.stringify(input) },
    ),
  listLeadershipContestants: () => request<{ data: LeadershipContestantRow[] }>('/admin/leadership-contestants'),
  createLeadershipContestant: (input: { name: string; contestName: string; reason: string }) =>
    request<LeadershipContestantRow>('/admin/leadership-contestants', { method: 'POST', body: JSON.stringify(input) }),
  updateLeadershipContestant: (
    id: string,
    input: Partial<{ name: string; contestName: string; active: boolean }> & { reason: string },
  ) =>
    request<LeadershipContestantRow>(`/admin/leadership-contestants/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    }),
  saveRiding: (
    ridingNumber: number,
    input: { name: string; qomonApiKey: string; qomonApiBase?: string | null; active?: boolean },
  ) =>
    request<RidingRow>(`/admin/ridings/${ridingNumber}`, { method: 'PUT', body: JSON.stringify(input) }),
  updateRiding: (
    ridingNumber: number,
    input: Partial<{ name: string; qomonApiKey: string; qomonApiBase: string | null; active: boolean }>,
  ) =>
    request<RidingRow>(`/admin/ridings/${ridingNumber}`, { method: 'PATCH', body: JSON.stringify(input) }),
  deleteRiding: (ridingNumber: number) =>
    request<void>(`/admin/ridings/${ridingNumber}`, { method: 'DELETE' }),
  importRidings: (rows: RidingImportRow[]) =>
    request<RidingImportResult>('/admin/ridings/import', { method: 'POST', body: JSON.stringify(rows) }),
  listEntityReports: (periodId: number) =>
    request<{ data: EntityReportSummaryRow[] }>(`/periods/${periodId}/entity-reports`),
  generateEntityReport: (periodId: number, input: GenerateEntityReportInput) =>
    request<GeneratedEntityReportResult>(`/periods/${periodId}/entity-reports`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  getEntityReport: (id: string) => request<EntityReportDetail>(`/entity-reports/${id}`),
  entityReportCsvUrl: (id: string) => `${BASE}/entity-reports/${id}/csv`,
  markEntityReportSentToCfo: (id: string, reason: string) =>
    request<unknown>(`/entity-reports/${id}/sent-to-cfo`, { method: 'POST', body: JSON.stringify({ reason }) }),
  listRtdFilings: () => request<{ data: RtdFilingSummary[] }>('/rtd/filings'),
  getRtdDraft: (year: number) => request<RtdDraft>(`/rtd/draft?year=${year}`),
  prepareRtdFiling: (input: PrepareRtdFilingInput) =>
    request<PreparedRtdFiling>('/rtd/filings', { method: 'POST', body: JSON.stringify(input) }),
  sendRtdFiling: (id: string, input: { reason: string }) =>
    request<SentRtdFiling>(`/rtd/filings/${id}/send`, { method: 'POST', body: JSON.stringify(input) }),
  rtdFilingDownloadUrl: (id: string) => `${BASE}/rtd/filings/${id}/download`,
};
