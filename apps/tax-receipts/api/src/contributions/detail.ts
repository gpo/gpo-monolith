import { isAgencyContribution } from '@gpo/tax-receipts-core';
import { formatAddress, type FormattedAddress } from '../contacts/address.js';
import type { PrismaClient } from '../generated/prisma/index.js';
import { MissingRecipientNameError, resolveRecipientName, type RecipientSubject } from '../receipts/recipient.js';

/**
 * Contribution detail (ticket 1.5, screens.md 3): one contribution, the
 * payment behind it, editable metadata, allocations/receipts, RTD
 * inclusions, WorkItems, and its slice of the change-log. `qomon` is import
 * provenance for payments that came from a Qomon transaction (null for
 * manual entries); its sync state is what "last seen in Qomon" renders from.
 */

export interface ContributionDetail {
  id: string;
  status: string;
  supersedesId: string | null;
  contact: {
    id: string;
    name: string;
    email: string | null;
    address: FormattedAddress | null;
    contributorType: string;
    /** the contributor id on EO filings (Contact.contributorId) */
    contributorId: string;
    /** null for a tool-owned contact (D13) */
    qomonContactId: string | null;
  };
  amountCents: number;
  acceptedAt: string;
  note: string | null;
  /** the money event behind this contribution (D12) */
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
    /** every ACTIVE contribution on this payment, this one included: how one
     *  payment is split across donors and entities (EO evaluation row 28) */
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
  /** import provenance; null for MANUAL and LEGACY_IMPORT payments */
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
    /** derived, never stored: GPO received money directed to another entity
     *  as its agent (EO evaluation row 26; the ALL report's Agency_Contribution) */
    agencyContribution: boolean;
    goodsServices: boolean;
    nonDeductibleCents: number;
    processedDate: string | null;
    sourceCode: string;
    exceptionReason: string | null;
    /** what a receipt for it prints as its recipient (#185); null when Cedar
     *  has no legal name for the entity, with `recipientMissing` saying which */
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
      /** the recipient the receipt printed; null on a receipt issued before
       *  recipients were recorded */
      recipientName: string | null;
      /** a cancelled receipt's documents (EO row 62, #187); null unless the
       *  receipt is cancelled */
      cancellation: {
        /** whether the stamped CANCELLED copy exists (not for a receipt that
         *  had no PDF) */
        hasCancelledCopy: boolean;
        /** the newest Notice of Cancellation, if one was generated */
        notice: { id: string; reasonCategory: string; createdAt: string } | null;
        /** the latest email of the notice to the donor, if any */
        email: { status: string; toAddress: string; queuedAt: string; simulated: boolean } | null;
      } | null;
    };
  }>;
  rtdInclusions: Array<{
    id: string;
    rtdFilingId: string;
    amountCents: number;
    aggregateAfterCents: number;
  }>;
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

export async function getContributionDetail(
  prisma: PrismaClient,
  contributionId: string,
  /** per-riding access grant; `null` = unrestricted. A row outside scope
   *  (and not party-level) is treated as not found, same as a 404. */
  ridingScope: readonly number[] | null,
): Promise<ContributionDetail | null> {
  const row = await prisma.contribution.findUnique({
    where: { id: contributionId },
    include: {
      contact: true,
      leadershipContestant: true,
      payment: {
        include: {
          contact: { select: { name: true } },
          qomonLink: true,
          contributions: {
            where: { status: 'ACTIVE' },
            include: { contact: true, leadershipContestant: true },
            orderBy: { createdAt: 'asc' },
          },
        },
      },
      allocations: {
        include: {
          receipt: {
            include: {
              eoForms: { where: { kind: 'CANCELLATION', artifactId: { not: null } }, select: { id: true } },
              cancellationNotices: {
                orderBy: { createdAt: 'desc' },
                take: 1,
                select: { id: true, reasonCategory: true, createdAt: true },
              },
              emailMessages: { where: { purpose: 'CANCELLATION' }, orderBy: { queuedAt: 'desc' }, take: 1 },
            },
          },
        },
      },
      rtdInclusions: true,
    },
  });
  if (!row) return null;
  if (ridingScope !== null && row.ridingNumber != null && !ridingScope.includes(row.ridingNumber)) {
    return null;
  }

  const attributedCents = row.payment.contributions.reduce((sum, c) => sum + c.amountCents, 0);

  const [workItems, changeLog] = await Promise.all([
    prisma.workItem.findMany({
      where: { subjectType: 'Contribution', subjectId: contributionId },
      orderBy: { openedAt: 'desc' },
    }),
    prisma.changeLogEntry.findMany({
      where: {
        OR: [
          // 'ContributionMetadata' is legacy: entries written before the fold (D12)
          { subjectId: contributionId, subjectType: { in: ['Contribution', 'ContributionMetadata'] } },
          { subjectId: row.paymentId, subjectType: 'Payment' },
        ],
      },
      orderBy: { at: 'desc' },
      include: { actor: { select: { name: true } } },
    }),
  ]);

  return {
    id: row.id,
    status: row.status,
    supersedesId: row.supersedesId,
    contact: {
      id: row.contact.id,
      name: row.contact.name,
      email: row.contact.email,
      address: formatAddress(row.contact.addresses),
      contributorType: row.contact.contributorType,
      contributorId: row.contact.contributorId,
      qomonContactId: row.contact.qomonContactId === null ? null : String(row.contact.qomonContactId),
    },
    amountCents: row.amountCents,
    acceptedAt: row.acceptedAt.toISOString(),
    note: row.note,
    payment: {
      id: row.payment.id,
      contactId: row.payment.contactId,
      contactName: row.payment.contact.name,
      source: row.payment.source,
      method: row.payment.method,
      state: row.payment.state,
      amountCents: row.payment.amountCents,
      currency: row.payment.currency,
      receivedAt: row.payment.receivedAt.toISOString(),
      externalRef: row.payment.externalRef,
      payerName: row.payment.payerName,
      note: row.payment.note,
      unattributedCents: row.payment.amountCents - attributedCents,
      // the descriptive fields read as null until a period resolves, as in the list
      contributions: row.payment.contributions.map((c) => ({
        id: c.id,
        contactName: c.contact.name,
        amountCents: c.amountCents,
        periodId: c.periodId,
        entityKind: c.periodId === null ? null : c.entityKind,
        ridingNumber: c.periodId === null ? null : c.ridingNumber,
        leadershipContestantName: c.leadershipContestant?.name ?? null,
        receivedBy: c.periodId === null ? null : c.receivedBy,
        agencyContribution: c.periodId === null ? null : isAgencyContribution(c.receivedBy, c.entityKind),
      })),
    },
    qomon: row.payment.qomonLink
      ? {
          transactionId: row.payment.qomonLink.qomonTransactionId.toString(),
          bundleId:
            row.payment.qomonLink.qomonBundleId != null
              ? row.payment.qomonLink.qomonBundleId.toString()
              : null,
          paymentMethodKind: row.payment.qomonLink.qomonPaymentMethodKind,
          codeCampaign: row.payment.qomonLink.codeCampaign,
          firstSeenAt: row.payment.qomonLink.firstSeenAt.toISOString(),
          lastSyncedAt: row.payment.qomonLink.lastSyncedAt
            ? row.payment.qomonLink.lastSyncedAt.toISOString()
            : null,
          deletedInQomonAt: row.payment.qomonLink.deletedInQomonAt
            ? row.payment.qomonLink.deletedInQomonAt.toISOString()
            : null,
        }
      : null,
    // null until a period resolves: the columns' defaults are not "metadata yet"
    metadata:
      row.periodId !== null
        ? {
            periodId: row.periodId,
            ridingNumber: row.ridingNumber,
            entityKind: row.entityKind,
            leadershipContestantId: row.leadershipContestantId,
            leadershipContestantName: row.leadershipContestant?.name ?? null,
            receivedBy: row.receivedBy,
            agencyContribution: isAgencyContribution(row.receivedBy, row.entityKind),
            goodsServices: row.goodsServices,
            nonDeductibleCents: row.nonDeductibleCents,
            processedDate: row.processedDate ? row.processedDate.toISOString() : null,
            sourceCode: row.sourceCode,
            exceptionReason: row.exceptionReason,
            ...(await recipientFor(prisma, row)),
          }
        : null,
    allocations: row.allocations.map((a) => ({
      id: a.id,
      amountCents: a.amountCents,
      receipt: {
        id: a.receipt.id,
        receiptNumber: a.receipt.receiptNumber,
        status: a.receipt.status,
        issueDate: a.receipt.issueDate.toISOString(),
        recipientName: a.receipt.recipientName,
        cancellation:
          a.receipt.status !== 'CANCELLED'
            ? null
            : {
                hasCancelledCopy: a.receipt.eoForms.length > 0,
                notice: a.receipt.cancellationNotices[0]
                  ? {
                      id: a.receipt.cancellationNotices[0].id,
                      reasonCategory: a.receipt.cancellationNotices[0].reasonCategory,
                      createdAt: a.receipt.cancellationNotices[0].createdAt.toISOString(),
                    }
                  : null,
                email: a.receipt.emailMessages[0]
                  ? {
                      status: a.receipt.emailMessages[0].status,
                      toAddress: a.receipt.emailMessages[0].toAddress,
                      queuedAt: a.receipt.emailMessages[0].queuedAt.toISOString(),
                      simulated: a.receipt.emailMessages[0].simulated,
                    }
                  : null,
              },
      },
    })),
    rtdInclusions: row.rtdInclusions.map((i) => ({
      id: i.id,
      rtdFilingId: i.rtdFilingId,
      amountCents: i.amountCents,
      aggregateAfterCents: i.aggregateAfterCents,
    })),
    workItems: workItems.map((w) => ({
      id: w.id,
      kind: w.kind,
      ruleRef: w.ruleRef,
      status: w.status,
      openedAt: w.openedAt.toISOString(),
      closedAt: w.closedAt ? w.closedAt.toISOString() : null,
      resolutionNote: w.resolutionNote,
    })),
    changeLog: changeLog.map((c) => ({
      id: c.id,
      subjectType: c.subjectType,
      actorUserId: c.actorUserId,
      actorName: c.actor?.name ?? null,
      reason: c.reason,
      before: c.before,
      after: c.after,
      at: c.at.toISOString(),
      correlationId: c.correlationId,
    })),
  };
}

async function recipientFor(
  prisma: PrismaClient,
  row: RecipientSubject,
): Promise<{ recipientName: string | null; recipientMissing: string | null }> {
  try {
    return { recipientName: await resolveRecipientName(prisma, row), recipientMissing: null };
  } catch (err) {
    if (err instanceof MissingRecipientNameError) return { recipientName: null, recipientMissing: err.message };
    throw err;
  }
}
