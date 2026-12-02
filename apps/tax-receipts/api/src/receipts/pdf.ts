import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { degrees, PDFDocument, rgb, StandardFonts, type PDFFont, type PDFPage } from 'pdf-lib';
import { etIsoDate } from '@gpo/tax-receipts-core';
import type { ReceiptLayout } from '../generated/prisma/index.js';

/**
 * Individual receipt PDF rendering (ticket 3.1). Draws onto the same
 * triplicate template used by the legacy batch tool
 * (`scripts/generate_tax_receipt_pdfs/generate.mjs`, copied into
 * `assets/receipt-template.pdf`) so a tool-issued receipt is laid out
 * identically to receipts already on file with EO: the template page has
 * three stamped copies (office / donor / political-entity), each filled with
 * the same fields.
 *
 * `recipientName` ("Received By") is the receipt's recorded recipient
 * (`Receipt.recipientName`, resolved from the contribution by
 * `recipient.ts`), never typed at issue time (#185). A long legal name wraps
 * onto further lines rather than being cut off (`drawReceivedBy`).
 */

export interface ReceiptPdfData {
  receiptNumber: string;
  issueDate: Date;
  /** the acceptance date, or the first one on a combined receipt */
  acceptedAt: Date;
  /** the last acceptance date on a combined receipt (`combined.ts`); a
   *  later day than `acceptedAt` prints as a range */
  acceptedThrough?: Date | null;
  eligibleAmountCents: number;
  isGoodsServices: boolean;
  /** the party, association, campaign, or leadership contestant the
   *  contribution was made to, as recorded on the receipt */
  recipientName: string;
  eoContributorId: string | null;
  contributorName: string;
  addressLine1: string;
  addressLine2: string | null;
  city: string;
  province: string;
  postalCode: string;
  country: string;
  /** set on a receipt that replaces a cancelled one; printed on every copy
   *  (corrections.md principle 4). */
  replacesReceiptNumber?: string | null;
  /** marks a lost-receipt reprint (status L) as a copy on all three
   *  portions: "COPY" on each, plus the template's diagonal "Duplicate Copy"
   *  on the top portion, which the template leaves unmarked (EO evaluation
   *  row 60). */
  isCopy?: boolean;
  /** which receipt layout to draw (ReceiptSettings); the caller reads the
   *  setting so every render path agrees */
  layout: ReceiptLayout;
}


const TEMPLATE_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'assets',
  'receipt-template.pdf',
);

let templateBytesPromise: Promise<Buffer> | undefined;

/** The receipt template's bytes. The Notice of Cancellation reuses its
 *  authorized signature (`corrections/notice-of-cancellation.ts`). */
export function loadTemplateBytes(): Promise<Buffer> {
  templateBytesPromise ??= readFile(TEMPLATE_PATH);
  return templateBytesPromise;
}

/** The Eastern date, as the EO reports give it (`formatEoDate`): a
 *  receipt issued in the evening reads that day, not the next UTC day. */
function formatIsoDate(d: Date): string {
  return etIsoDate(d);
}

/** "2026-03-01", or "2026-03-01 to 2026-05-02" for a combined receipt whose
 *  contributions were accepted on different days. */
function formatReceivedOn(data: ReceiptPdfData): string {
  const from = formatIsoDate(data.acceptedAt);
  const through = data.acceptedThrough ? formatIsoDate(data.acceptedThrough) : from;
  return through === from ? from : `${from} to ${through}`;
}

function formatDollars(cents: number): string {
  return (cents / 100).toFixed(2);
}

/** Right margin the "Received By" text keeps from the page edge. */
const RIGHT_MARGIN = 30;

/** Splits `text` into lines no wider than `maxWidth` at `size`, breaking at
 *  spaces, and mid-word only for a single word longer than a line. */
export function wrapText(text: string, font: PDFFont, size: number, maxWidth: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const candidate = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
      line = candidate;
      continue;
    }
    if (line) lines.push(line);
    let rest = word;
    while (font.widthOfTextAtSize(rest, size) > maxWidth) {
      let cut = rest.length - 1;
      while (cut > 1 && font.widthOfTextAtSize(rest.slice(0, cut), size) > maxWidth) cut -= 1;
      lines.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    line = rest;
  }
  if (line) lines.push(line);
  return lines;
}

/**
 * The "Received By" line, last in the right-hand column. A legal name can be
 * long (`047 - Campaign to Elect Aislinn Clancy - 2025`), and the receipt
 * must print it in full on every portion (#185). The name wraps onto
 * continuation lines indented under it; past two lines at 9pt, the line
 * shrinks (to 7pt at the smallest) so it stays inside the portion, clear of
 * the signature.
 */
function drawReceivedBy(
  page: PDFPage,
  font: PDFFont,
  recipientName: string,
  x: number,
  y: number,
  lineHeight: number,
  pageWidth: number,
): void {
  const label = 'Received By: ';
  const maxWidth = pageWidth - RIGHT_MARGIN - x;
  let size = 9;
  let lines = wrapText(label + recipientName, font, size, maxWidth);
  while (lines.length > 2 && size > 7) {
    size -= 0.5;
    lines = wrapText(label + recipientName, font, size, maxWidth);
  }
  const step = lines.length > 1 ? Math.min(lineHeight, size + 2) : lineHeight;
  page.drawText(lines.join('\n'), { x, y, size, lineHeight: step, font });
}

function drawRow(position: number, page: PDFPage, font: PDFFont, data: ReceiptPdfData, width: number, height: number): void {
  page.drawText(
    `Issue Date: ${formatIsoDate(data.issueDate)}\n` +
      `Received on: ${formatReceivedOn(data)}\n` +
      `Eligible Amount: $${formatDollars(data.eligibleAmountCents)}\n` +
      `Contribution Type: ${data.isGoodsServices ? 'Goods and Services' : 'Monetary'}`,
    { x: width - 250, y: height - 115 - position, size: 9, lineHeight: 18, font },
  );
  drawReceivedBy(page, font, data.recipientName, width - 250, height - 115 - position - 4 * 18, 18, width);
  page.drawText(`Receipt No: ${data.receiptNumber}\nReceived from:\n`, {
    x: 40,
    y: height - 110 - position,
    size: 9,
    lineHeight: 14,
    font,
  });
  const addressLines = [
    data.contributorName,
    [data.addressLine1, data.addressLine2].filter(Boolean).join(', '),
    `${data.city} ${data.province} ${data.postalCode.replace(' ', '')}`,
    data.country,
  ];
  page.drawText(addressLines.join('\n').toUpperCase(), {
    x: 70,
    y: height - 150 - position,
    size: 9,
    lineHeight: 11,
    font,
  });
  if (data.replacesReceiptNumber) {
    page.drawText(`This cancels and replaces receipt #${data.replacesReceiptNumber}`, {
      x: 40,
      y: height - 215 - position,
      size: 8,
      font,
    });
  }
  if (data.isCopy) {
    page.drawText('COPY', { x: width / 2 - 20, y: height - 215 - position, size: 14, font });
  }
}

/** Ontario accepts contributions from individuals only, so `ContributorType`
 *  has the one value (EO evaluation row 56). */
const CONTRIBUTOR_TYPE_LABEL = 'Individual';

/** The `CONTRIBUTOR_TYPE` layout: `drawRow` with a sixth line in the
 *  right-hand column. Six lines at 15pt fill the band five fill at 18pt,
 *  clear of the template's signature image. Kept separate from `drawRow` so
 *  the legacy layout stays exactly as it was. */
function drawRowWithContributorType(
  position: number,
  page: PDFPage,
  font: PDFFont,
  data: ReceiptPdfData,
  width: number,
  height: number,
): void {
  page.drawText(
    `Issue Date: ${formatIsoDate(data.issueDate)}\n` +
      `Received on: ${formatReceivedOn(data)}\n` +
      `Eligible Amount: $${formatDollars(data.eligibleAmountCents)}\n` +
      `Contributor Type: ${CONTRIBUTOR_TYPE_LABEL}\n` +
      `Contribution Type: ${data.isGoodsServices ? 'Goods and Services' : 'Monetary'}`,
    { x: width - 250, y: height - 115 - position, size: 9, lineHeight: 15, font },
  );
  drawReceivedBy(page, font, data.recipientName, width - 250, height - 115 - position - 5 * 15, 15, width);
  page.drawText(`Receipt No: ${data.receiptNumber}\nReceived from:\n`, {
    x: 40,
    y: height - 110 - position,
    size: 9,
    lineHeight: 14,
    font,
  });
  const addressLines = [
    data.contributorName,
    [data.addressLine1, data.addressLine2].filter(Boolean).join(', '),
    `${data.city} ${data.province} ${data.postalCode.replace(' ', '')}`,
    data.country,
  ];
  page.drawText(addressLines.join('\n').toUpperCase(), {
    x: 70,
    y: height - 150 - position,
    size: 9,
    lineHeight: 11,
    font,
  });
  if (data.replacesReceiptNumber) {
    page.drawText(`This cancels and replaces receipt #${data.replacesReceiptNumber}`, {
      x: 40,
      y: height - 215 - position,
      size: 8,
      font,
    });
  }
  if (data.isCopy) {
    page.drawText('COPY', { x: width / 2 - 20, y: height - 215 - position, size: 14, font });
  }
}

/** The template prints a diagonal "Duplicate Copy" on its second and third
 *  portions only, since the top one is normally the original. A lost-receipt
 *  reprint has no original, so the top portion gets the same mark, drawn
 *  where the template draws it on the portions below. */
function drawTopDuplicateMark(page: PDFPage, font: PDFFont, height: number): void {
  const text = 'Duplicate Copy';
  const size = 25;
  page.drawText(text, {
    x: 236,
    y: height - 138,
    size,
    font,
    rotate: degrees(42),
    color: rgb(0.62, 0.62, 0.62),
  });
}

/** Where each of the template's three portions (contributor, party, EO)
 *  starts, measured down from the top of the page, and how tall each is.
 *  Shared with anything that marks every portion, such as the cancelled
 *  stamp (`corrections/cancellation-notice.ts`). */
export const RECEIPT_PORTION_HEIGHT = 255;
export const RECEIPT_PORTION_OFFSETS = [0, RECEIPT_PORTION_HEIGHT, RECEIPT_PORTION_HEIGHT * 2] as const;

const ROW_RENDERERS: Record<ReceiptLayout, typeof drawRow> = {
  LEGACY: drawRow,
  CONTRIBUTOR_TYPE: drawRowWithContributorType,
};

/** Render one issued receipt as a single-page PDF (the template's three
 *  stamped copies), returning the file bytes. */
export async function renderReceiptPdf(data: ReceiptPdfData): Promise<Buffer> {
  const templateBytes = await loadTemplateBytes();
  const templatePdf = await PDFDocument.load(templateBytes);
  const templatePage = templatePdf.getPage(0);
  const { width, height } = templatePage.getSize();

  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const [copiedPage] = await pdfDoc.copyPages(templatePdf, [0]);
  if (!copiedPage) throw new Error('receipt template has no pages to copy');
  pdfDoc.addPage(copiedPage);

  if (data.eoContributorId) {
    const idWidth = font.widthOfTextAtSize(data.eoContributorId, 8);
    copiedPage.drawText(data.eoContributorId, {
      x: width - idWidth - 37,
      y: height - 20,
      size: 8,
      font,
    });
  }

  const drawLayoutRow = ROW_RENDERERS[data.layout];
  for (const position of RECEIPT_PORTION_OFFSETS) {
    drawLayoutRow(position, copiedPage, font, data, width, height);
  }
  if (data.isCopy) drawTopDuplicateMark(copiedPage, font, height);

  return Buffer.from(await pdfDoc.save());
}
