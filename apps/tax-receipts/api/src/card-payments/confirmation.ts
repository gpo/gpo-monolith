import { centsToDisplay, etIsoDate } from '@gpo/tax-receipts-core';
import type { ChangeLogContext } from '../changelog/write.js';

/**
 * The donor's payment confirmation (virtual terminal, #183): sent as soon as
 * Stripe confirms a card payment, through the email outbox like every other
 * donor email (so it is simulated unless live sending is on).
 *
 * It must not look like a tax receipt: the receipt goes out later, in an
 * issuance run. It carries no receipt number, no eligible amount, and says
 * plainly that it is not a receipt. The wording is a draft until GPO signs
 * it off (an open item on #183).
 */

export function entityDescription(c: {
  entityKind: string;
  ridingNumber: number | null;
  leadershipContestant?: { name: string } | null;
}): string {
  switch (c.entityKind) {
    case 'CA':
      return `the Green Party of Ontario constituency association in riding ${c.ridingNumber}`;
    case 'CAMPAIGN':
      return `the Green Party of Ontario campaign in riding ${c.ridingNumber}`;
    case 'LEADERSHIP':
      return c.leadershipContestant ? `${c.leadershipContestant.name}'s leadership campaign` : 'a leadership campaign';
    default:
      return 'the Green Party of Ontario';
  }
}

export function renderPaymentConfirmation(input: {
  donorName: string;
  amountCents: number;
  chargedAt: Date;
  entity: string;
  reference: string;
}): { subject: string; textBody: string } {
  const amount = centsToDisplay(input.amountCents);
  return {
    subject: 'Thank you for your donation',
    textBody: [
      `Dear ${input.donorName},`,
      '',
      `Thank you. This confirms that we received your card payment of ${amount} on ${etIsoDate(input.chargedAt)}, given to ${input.entity}.`,
      '',
      `Payment reference: ${input.reference}`,
      '',
      'This email is not a tax receipt. If your donation is eligible, your official receipt for income tax purposes will be sent to you separately.',
      '',
      'Green Party of Ontario',
    ].join('\n'),
  };
}

export async function queuePaymentConfirmation(ctx: ChangeLogContext, input: { cardPaymentId: string }): Promise<void> {
  const cp = await ctx.tx.cardPayment.findUniqueOrThrow({
    where: { id: input.cardPaymentId },
    include: {
      payment: {
        include: {
          contact: true,
          contributions: { include: { leadershipContestant: { select: { name: true } } }, take: 1 },
        },
      },
    },
  });
  const contact = cp.payment.contact;
  const toAddress = contact.email?.trim();
  if (!toAddress) {
    await ctx.log({
      subjectType: 'CardPayment',
      subjectId: cp.id,
      reason: 'no payment confirmation sent: the donor has no email address on file',
      after: { event: 'confirmation_skipped' },
    });
    return;
  }
  const contribution = cp.payment.contributions[0];
  const { subject, textBody } = renderPaymentConfirmation({
    donorName: contact.name,
    amountCents: cp.payment.amountCents,
    chargedAt: cp.settledAt ?? new Date(),
    entity: contribution ? entityDescription(contribution) : 'the Green Party of Ontario',
    reference: cp.stripeChargeId ?? cp.stripePaymentIntentId ?? cp.id,
  });
  const message = await ctx.tx.emailMessage.create({
    data: {
      purpose: 'PAYMENT_CONFIRMATION',
      contactId: contact.id,
      toAddress,
      subject,
      textBody,
      queuedByUserId: cp.takenByUserId,
    },
  });
  await ctx.log({
    subjectType: 'CardPayment',
    subjectId: cp.id,
    reason: `payment confirmation queued to ${toAddress}`,
    after: { event: 'confirmation_queued', emailMessageId: message.id },
  });
}
