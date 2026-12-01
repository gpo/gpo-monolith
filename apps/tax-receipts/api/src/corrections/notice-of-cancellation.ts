import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import { storeArtifact, type ArtifactStoreDeps } from '../artifacts/store.js';
import { withChangeLog } from '../changelog/write.js';
import type { CancellationNotice, CancellationReason, Prisma, PrismaClient } from '../generated/prisma/index.js';
import { ReceiptNotFoundError } from '../receipts/errors.js';
import { loadTemplateBytes, wrapText } from '../receipts/pdf.js';
import {
  PARTY_LEGAL_NAME,
  PARTY_MAILING_ADDRESS,
  PARTY_PHONE,
  resolveRecipientName,
} from '../receipts/recipient.js';
import { getReceiptSettings } from '../receipts/settings.js';
import { CancellationNoticeError } from './cancellation-notice.js';

/**
 * The Notice of Cancellation (#187; EFA s. 17(9), EO evaluation row 62, EO
 * item 5.3; Party CFO Handbook p. 52, 53 and 66). When a cancelled receipt's
 * contributor copy can't be recovered, the party CFO sends the contributor
 * this notice, within 30 days of learning the contribution is ineligible,
 * and a copy goes to EO with the financial statements.
 *
 * It carries every field on EO's sample form. Cedar fills the party, the
 * contributor, and the cancelled receipt's facts from the receipt itself; the
 * CFO records the reason category, an explanation, and whether a refund
 * cheque and a replacement receipt are enclosed. The party CFO signs it for
 * every entity, with the name and phone under Admin > Receipts and the
 * authorized signature the receipts print.
 *
 * Each notice is stored as its own row and PDF (`CancellationNotice`),
 * append-only: a corrected notice is a new one, and the newest is the
 * receipt's notice. It is a different document from the receipt's stamped
 * CANCELLED copy (`cancellation-notice.ts`), which stays available
 * separately.
 */

export const CANCELLATION_REASONS = [
  'INELIGIBLE_SOURCE',
  'OVER_CONTRIBUTION',
  'CORRECTION',
  'LOST_ORIGINAL',
  'OTHER',
] as const satisfies readonly CancellationReason[];

export const CANCELLATION_REASON_LABELS: Record<CancellationReason, string> = {
  INELIGIBLE_SOURCE: 'Contribution from an ineligible source',
  OVER_CONTRIBUTION: 'Over-contribution',
  CORRECTION: 'Correction to the original receipt',
  LOST_ORIGINAL: 'Lost original receipt',
  OTHER: 'Other',
};

type Db = PrismaClient | Prisma.TransactionClient;

/** What Cedar fills in from the cancelled receipt. */
export interface NoticeFacts {
  receiptId: string;
  receiptNumber: string;
  contributorName: string;
  contributorEmail: string | null;
  contributorAddress: string[];
  /** the entity that issued the receipt, as it printed ("Received By") */
  issuingEntity: string;
  amountCents: number;
  form: 'Monetary' | 'Goods or services';
  acceptedFrom: Date;
  acceptedThrough: Date;
  issueDate: Date;
  /** the receipt that replaced this one, when it was reissued */
  replacementReceiptNumber: string | null;
}

/** What the party CFO records on the notice. */
export interface NoticeChoices {
  reasonCategory: CancellationReason;
  explanation: string;
  refundChequeEnclosed: boolean;
  replacementReceiptEnclosed: boolean;
}

export interface NoticePdfData extends NoticeFacts, NoticeChoices {
  signedByName: string;
  signedByPhone: string;
  signedOn: Date;
}

export async function loadNoticeFacts(db: Db, receiptId: string): Promise<NoticeFacts> {
  const receipt = await db.receipt.findUnique({
    where: { id: receiptId },
    include: {
      contact: { select: { email: true } },
      addressSnapshot: true,
      replacedBy: { select: { receiptNumber: true } },
      allocations: {
        include: {
          contribution: {
            select: {
              acceptedAt: true,
              goodsServices: true,
              entityKind: true,
              ridingNumber: true,
              periodId: true,
              leadershipContestantId: true,
            },
          },
        },
      },
    },
  });
  if (!receipt) throw new ReceiptNotFoundError(receiptId);
  if (receipt.status !== 'CANCELLED') {
    throw new CancellationNoticeError(
      `receipt ${receipt.receiptNumber} is ${receipt.status}, not cancelled; only a cancelled receipt has a Notice of Cancellation`,
      409,
    );
  }
  const contributions = receipt.allocations.map((a) => a.contribution);
  const first = contributions[0];
  if (!first) {
    throw new CancellationNoticeError(`receipt ${receipt.receiptNumber} covers no contributions`, 422);
  }
  const accepted = contributions.map((c) => c.acceptedAt.getTime()).sort((a, b) => a - b);
  const a = receipt.addressSnapshot;
  return {
    receiptId: receipt.id,
    receiptNumber: receipt.receiptNumber,
    contributorName: receipt.contactNameSnapshot,
    contributorEmail: receipt.contact.email?.trim() || null,
    contributorAddress: [
      a.line1,
      ...(a.line2 ? [a.line2] : []),
      `${a.city} ${a.province} ${a.postalCode}`.trim(),
      ...(a.country && a.country !== 'CA' ? [a.country] : []),
    ],
    // a receipt issued before #185 recorded no recipient; its contribution names it
    issuingEntity: receipt.recipientName ?? (await resolveRecipientName(db, first)),
    amountCents: receipt.allocations.reduce((sum, x) => sum + x.amountCents, 0),
    form: contributions.every((c) => c.goodsServices) ? 'Goods or services' : 'Monetary',
    acceptedFrom: new Date(accepted[0]!),
    acceptedThrough: new Date(accepted[accepted.length - 1]!),
    issueDate: receipt.issueDate,
    replacementReceiptNumber: receipt.replacedBy?.receiptNumber ?? null,
  };
}

/** Every notice recorded for a receipt, newest first. */
export async function listCancellationNotices(db: Db, receiptId: string): Promise<CancellationNotice[]> {
  return db.cancellationNotice.findMany({ where: { receiptId }, orderBy: { createdAt: 'desc' } });
}

/** The receipt's notice: the newest one recorded, with its PDF. */
export async function findLatestCancellationNotice(db: Db, receiptId: string) {
  return db.cancellationNotice.findFirst({
    where: { receiptId },
    include: { artifact: true },
    orderBy: { createdAt: 'desc' },
  });
}

export interface GenerateCancellationNoticeInput extends NoticeChoices {
  receiptId: string;
  actorUserId: string;
  /** mandatory (invariant 5) */
  reason: string;
  /** the signing date; defaults to now */
  now?: Date;
}

/**
 * Records a Notice of Cancellation for a cancelled receipt and stores its
 * PDF. Refused when the receipt isn't cancelled, when the party CFO's name
 * or phone isn't recorded, when the explanation is blank, or when a
 * replacement is said to be enclosed but the receipt was never replaced.
 */
export async function generateCancellationNotice(
  deps: ArtifactStoreDeps,
  input: GenerateCancellationNoticeInput,
): Promise<CancellationNotice> {
  const facts = await loadNoticeFacts(deps.prisma, input.receiptId);
  const explanation = input.explanation.trim();
  if (!explanation) throw new CancellationNoticeError('the notice needs an explanation of the reason', 422);
  if (input.replacementReceiptEnclosed && !facts.replacementReceiptNumber) {
    throw new CancellationNoticeError(
      `receipt ${facts.receiptNumber} has no replacement receipt to enclose; reissue it first, or untick the replacement`,
      422,
    );
  }
  const settings = await getReceiptSettings(deps.prisma);
  const signedByName = settings.partyCfoName.trim();
  const signedByPhone = settings.partyCfoPhone.trim();
  if (!signedByName || !signedByPhone) {
    throw new CancellationNoticeError(
      "the party CFO's name and phone are not recorded; add them under Admin > Receipts, then generate the notice",
      422,
    );
  }

  const signedOn = input.now ?? new Date();
  const choices: NoticeChoices = {
    reasonCategory: input.reasonCategory,
    explanation,
    refundChequeEnclosed: input.refundChequeEnclosed,
    replacementReceiptEnclosed: input.replacementReceiptEnclosed,
  };
  const bytes = await renderNoticeOfCancellationPdf({ ...facts, ...choices, signedByName, signedByPhone, signedOn });
  const artifact = await storeArtifact(deps, { kind: 'PDF', bytes, extension: 'pdf' });

  return withChangeLog(deps.prisma, { userId: input.actorUserId, reason: input.reason }, async (ctx) => {
    const notice = await ctx.tx.cancellationNotice.create({
      data: {
        receiptId: facts.receiptId,
        ...choices,
        replacementReceiptNumber: input.replacementReceiptEnclosed ? facts.replacementReceiptNumber : null,
        signedByName,
        signedByPhone,
        signedOn,
        artifactId: artifact.id,
        createdByUserId: input.actorUserId,
      },
    });
    await ctx.log({ subjectType: 'CancellationNotice', subjectId: notice.id, after: notice });
    await ctx.log({
      subjectType: 'Receipt',
      subjectId: facts.receiptId,
      after: { cancellationNoticeId: notice.id, noticeArtifactId: artifact.id },
    });
    return notice;
  });
}

// ---- The PDF -----------------------------------------------------------------

const PAGE_WIDTH = 612;
const PAGE_HEIGHT = 792;
const MARGIN = 54;
const LABEL_WIDTH = 190;
const BODY_SIZE = 10;
const LINE = 14;

/** The authorized signature on the receipt template's top portion. */
const SIGNATURE_BOX = { left: 415, bottom: 552, right: 530, top: 580 };

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** The signing date, as a calendar day in Ontario. */
function torontoDate(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(d);
}

function dollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

class Writer {
  y = PAGE_HEIGHT - MARGIN;
  constructor(
    readonly page: PDFPage,
    readonly font: PDFFont,
    readonly bold: PDFFont,
  ) {}

  heading(text: string) {
    this.y -= 8;
    this.page.drawText(text, { x: MARGIN, y: this.y, size: 11, font: this.bold, color: rgb(0.1, 0.35, 0.15) });
    this.y -= 4;
    this.page.drawLine({
      start: { x: MARGIN, y: this.y },
      end: { x: PAGE_WIDTH - MARGIN, y: this.y },
      thickness: 0.5,
      color: rgb(0.6, 0.6, 0.6),
    });
    this.y -= LINE;
  }

  /** A label and its value, the value wrapping in its column. */
  field(label: string, value: string | string[]) {
    this.page.drawText(label, { x: MARGIN, y: this.y, size: BODY_SIZE, font: this.bold });
    const width = PAGE_WIDTH - MARGIN - (MARGIN + LABEL_WIDTH);
    const lines = (Array.isArray(value) ? value : [value]).flatMap((v) =>
      wrapText(v || ' ', this.font, BODY_SIZE, width),
    );
    for (const [i, line] of lines.entries()) {
      if (i > 0) this.y -= LINE;
      this.page.drawText(line, { x: MARGIN + LABEL_WIDTH, y: this.y, size: BODY_SIZE, font: this.font });
    }
    this.y -= LINE + 2;
  }

  checkbox(checked: boolean, label: string) {
    const size = 9;
    this.page.drawRectangle({
      x: MARGIN,
      y: this.y - 1,
      width: size,
      height: size,
      borderWidth: 0.8,
      borderColor: rgb(0, 0, 0),
    });
    if (checked) {
      this.page.drawText('X', { x: MARGIN + 1.5, y: this.y, size: 9, font: this.bold });
    }
    this.page.drawText(label, { x: MARGIN + size + 8, y: this.y, size: BODY_SIZE, font: this.font });
    this.y -= LINE + 1;
  }

  paragraph(text: string, size = BODY_SIZE) {
    for (const line of wrapText(text, this.font, size, PAGE_WIDTH - 2 * MARGIN)) {
      this.page.drawText(line, { x: MARGIN, y: this.y, size, font: this.font });
      this.y -= size + 4;
    }
    this.y -= 4;
  }
}

/** Renders the notice as a one-page letter-size PDF. */
export async function renderNoticeOfCancellationPdf(data: NoticePdfData): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.setTitle(`Notice of Cancellation: receipt ${data.receiptNumber}`);
  doc.setAuthor(PARTY_LEGAL_NAME);
  const page = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const w = new Writer(page, font, bold);

  const title = 'Notice of Cancellation';
  page.drawText(title, {
    x: (PAGE_WIDTH - bold.widthOfTextAtSize(title, 18)) / 2,
    y: w.y,
    size: 18,
    font: bold,
  });
  w.y -= 16;
  const subtitle = 'Cancellation of an official receipt for a political contribution (Election Finances Act, s. 17(9))';
  page.drawText(subtitle, {
    x: (PAGE_WIDTH - font.widthOfTextAtSize(subtitle, 9)) / 2,
    y: w.y,
    size: 9,
    font,
  });
  w.y -= LINE + 4;

  w.heading('Political party');
  w.field('Name of party', PARTY_LEGAL_NAME);
  w.field('Address', [...PARTY_MAILING_ADDRESS]);

  w.heading('Contributor');
  w.field('Name', data.contributorName);
  w.field('Email', data.contributorEmail ?? 'none on file');
  w.field('Address', data.contributorAddress);

  w.heading('Cancelled receipt');
  w.field('Receipt number', data.receiptNumber);
  w.field('Issued by', data.issuingEntity);
  w.field('Amount of contribution', dollars(data.amountCents));
  w.field('Form of contribution', data.form);
  const from = isoDate(data.acceptedFrom);
  const through = isoDate(data.acceptedThrough);
  w.field('Date contribution accepted', from === through ? from : `${from} to ${through}`);
  w.field('Date receipt issued', isoDate(data.issueDate));

  w.heading('Reason for cancellation');
  for (const r of CANCELLATION_REASONS) w.checkbox(data.reasonCategory === r, CANCELLATION_REASON_LABELS[r]);
  w.y -= 2;
  w.field('Explanation', data.explanation);

  w.heading('Enclosed with this notice');
  w.checkbox(data.refundChequeEnclosed, 'Refund cheque');
  w.checkbox(
    data.replacementReceiptEnclosed,
    data.replacementReceiptEnclosed && data.replacementReceiptNumber
      ? `Replacement receipt (number ${data.replacementReceiptNumber})`
      : 'Replacement receipt',
  );
  w.y -= 4;
  w.paragraph(
    `Receipt ${data.receiptNumber} is cancelled. It can no longer be used to claim a tax credit for this ` +
      'contribution. Please destroy your copy of it.',
  );

  w.heading('Chief financial officer of the party');
  w.field('Name', data.signedByName);
  w.field('Telephone', data.signedByPhone);
  const template = await PDFDocument.load(await loadTemplateBytes());
  const signature = await doc.embedPage(template.getPage(0), SIGNATURE_BOX);
  const sigHeight = (SIGNATURE_BOX.top - SIGNATURE_BOX.bottom) * 1.2;
  const sigWidth = (SIGNATURE_BOX.right - SIGNATURE_BOX.left) * 1.2;
  w.y -= sigHeight - LINE;
  page.drawText('Signature', { x: MARGIN, y: w.y, size: BODY_SIZE, font: bold });
  page.drawPage(signature, { x: MARGIN + LABEL_WIDTH, y: w.y - 6, width: sigWidth, height: sigHeight });
  page.drawLine({
    start: { x: MARGIN + LABEL_WIDTH, y: w.y - 7 },
    end: { x: MARGIN + LABEL_WIDTH + sigWidth + 20, y: w.y - 7 },
    thickness: 0.5,
  });
  w.y -= LINE + 6;
  w.field('Date', torontoDate(data.signedOn));

  const footer = `${PARTY_LEGAL_NAME} · Tel: ${PARTY_PHONE} · A copy of this notice is kept with the receipt and goes to Elections Ontario.`;
  page.drawText(footer, {
    x: (PAGE_WIDTH - font.widthOfTextAtSize(footer, 7.5)) / 2,
    y: 30,
    size: 7.5,
    font,
    color: rgb(0.4, 0.4, 0.4),
  });

  return Buffer.from(await doc.save());
}
