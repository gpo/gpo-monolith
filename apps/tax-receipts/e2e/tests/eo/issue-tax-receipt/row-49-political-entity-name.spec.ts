// spec: specs/eo-issue-tax-receipt.md
// seed: tests/seed.spec.ts

import { expect, test, type Page } from '@playwright/test';
import { pdfTextFromBuffer, signIn } from '../../helpers.js';
import { addContributor, addPayment, createPeriod, issueSpace, newSuffix, signOut } from './recipe.js';

async function pdfOfFirstResult(page: Page): Promise<string> {
  const href = (await page.getByRole('link', { name: 'View PDF' }).first().getAttribute('href'))!;
  const response = await page.request.get(href);
  expect(response.status()).toBe(200);
  return pdfTextFromBuffer(await response.body());
}

test.describe('Issue Tax Receipt: issuance and receipt contents', () => {
  test('Row 49: Political entity name on the receipt, party and campaign', async ({ page }) => {
    const sfx = newSuffix();
    const campaignName = `121 - Campaign to Elect E2E Candidate ${sfx} - 2024`;

    // 2. (setup for both cases) As sysadmin create an ANNUAL period and a GENERAL_ELECTION period.
    await signIn(page, 'sysadmin');
    const partyPeriodId = await createPeriod(page, `${sfx}p`);
    const gePeriodId = await createPeriod(page, `${sfx}g`, { kind: 'GENERAL_ELECTION' });
    await signOut(page);

    // As admin add a contributor, a party payment, and a Campaign payment (riding 121) in the GE period.
    await signIn(page, 'admin');
    const donor = await addContributor(page, sfx);
    await addPayment(page, {
      donorName: donor.name,
      periodName: `E2E ${sfx}p`,
      amount: 50,
      receivedOn: '2024-01-10',
    });
    await addPayment(page, {
      donorName: donor.name,
      periodName: `E2E ${sfx}g`,
      amount: 25,
      receivedOn: '2024-01-12',
      recipient: 'Campaign',
      riding: '121',
    });
    await signOut(page);

    // 1. Party case. Issue from the ANNUAL period; a party receipt is received by 'Green Party of Ontario'; fetch the PDF.
    await signIn(page, 'cfo');
    await issueSpace(page, partyPeriodId, { reason: `E2E issue ${sfx}` });
    const partyText = await pdfOfFirstResult(page);
    expect(partyText).toContain('Received By: Green Party of Ontario');

    // 3. As cfo open the campaign space.
    await page.goto(`/spaces/${gePeriodId}/CAMPAIGN/issue?ridingNumber=121`);
    await expect(page.getByText(/Period \d+\s\S\sRiding 121\s\S\sCampaign/)).toBeVisible();
    await expect(page.getByText(/open work item\(s\) block issuance/)).toHaveCount(0);
    await expect(page.getByText('Receipts', { exact: true }).locator('..')).toHaveText(/^Receipts\s*1$/);
    await expect(page.getByText('Total amount', { exact: true }).locator('..')).toHaveText(
      /^Total amount\s*\$25\.00$/,
    );

    // 4. The new election has no campaign name for riding 121 yet, so issuance is refused and says which name.
    await expect(page.getByText(/no legal name for the campaign in riding 121/)).toBeVisible();
    // A missing legal name blocks the space, so it cannot even reach the generate step.
    await expect(page.getByRole('button', { name: 'Next: generate' })).toBeDisabled();

    // 5. The party CFO records the campaign's legal name under Admin > Recipient names.
    await page.goto('/admin/recipient-names');
    await page.getByRole('button', { name: 'New campaign name' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Election').selectOption({ label: `E2E ${sfx}g` });
    await dialog.getByRole('textbox', { name: 'Riding number' }).fill('121');
    await dialog.getByRole('textbox', { name: 'Legal name' }).fill(campaignName);
    await dialog.getByRole('textbox', { name: 'Reason (required)' }).fill(`E2E campaign name ${sfx}`);
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('cell', { name: campaignName })).toBeVisible();

    // 6. Issue; the recipient comes from the contribution and the registry, with nothing typed.
    await issueSpace(page, gePeriodId, { entity: 'CAMPAIGN', ridingNumber: 121, reason: `E2E issue ${sfx}` });
    await expect(page.getByText('1 issued, 0 failed.')).toBeVisible();

    // 7. Fetch the PDF.
    // A long legal name wraps onto a second line in the PDF, so compare with whitespace collapsed.
    const campaignText = (await pdfOfFirstResult(page)).replace(/\s+/g, ' ');
    expect(campaignText).toContain(`Received By: ${campaignName}`);
    expect(campaignText).not.toContain('Received By: Green Party of Ontario');
  });
});
