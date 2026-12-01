import { PDFParse } from 'pdf-parse';
import { describe, expect, it } from 'vitest';
import { renderReceiptPdf } from '../receipts/pdf.js';
import { renderCancellationNoticePdf } from './cancellation-notice.js';

async function extractText(bytes: Buffer): Promise<string> {
  const parser = new PDFParse({ data: new Uint8Array(bytes) });
  try {
    return (await parser.getText()).text;
  } finally {
    await parser.destroy();
  }
}

describe('renderCancellationNoticePdf (EO item 5.2, evaluation row 61)', () => {
  it('stamps CANCELLED on every one of the three portions', async () => {
    const receipt = await renderReceiptPdf({
      receiptNumber: 'GPO-00000042',
      issueDate: new Date('2026-03-15T00:00:00Z'),
      acceptedAt: new Date('2026-03-01T00:00:00Z'),
      eligibleAmountCents: 10_000,
      isGoodsServices: false,
      politicalEntityLabel: 'Green Party of Ontario',
      eoContributorId: '10000001',
      contributorName: 'Dana Donor',
      addressLine1: '1 Main St',
      addressLine2: null,
      city: 'Toronto',
      province: 'ON',
      postalCode: 'M1M 1M1',
      country: 'CA',
      layout: 'CONTRIBUTOR_TYPE',
    });
    expect(await extractText(receipt)).not.toContain('CANCELLED');

    const text = await extractText(await renderCancellationNoticePdf(receipt));
    expect(text.split('CANCELLED').length - 1).toBe(3);
    // the receipt itself is untouched underneath: its number is on every portion
    expect(text.split('GPO-00000042').length - 1).toBe(3);
  });
});
