// spec: specs/eo-issue-tax-receipt.md
// seed: tests/seed.spec.ts

import { expect, test } from '@playwright/test';
import { pdfTextFromBuffer, signIn } from '../../helpers.js';
import { addContributor, addPayment, createPeriod, issueSpace, newSuffix, signOut } from './recipe.js';

test.describe('Issue Tax Receipt: corrections', () => {
  test('Row 62: the Notice of Cancellation is generated, kept apart from the CANCELLED copy, and emailed', async ({ page }) => {
    const sfx = newSuffix();
    const email = `iris.${sfx}@e2e.test`;

    // 1. Recipe R1 to R4 with one $50 payment (the contributor has an email on file). As cfo cancel
    //    the receipt as in Row 61 (reason 'E2E cancel'). Close the modal.
    await signIn(page, 'sysadmin');
    const periodId = await createPeriod(page, sfx);
    await signOut(page);

    await signIn(page, 'admin');
    const donor = await addContributor(page, sfx);
    await addPayment(page, { donorName: donor.name, periodName: `E2E ${sfx}`, amount: 50, receivedOn: '2024-01-10' });
    await signOut(page);

    await signIn(page, 'cfo');
    const { receiptNumbers } = await issueSpace(page, periodId, { reason: `E2E issue ${sfx}` });
    expect(receiptNumbers).toHaveLength(1);
    const receiptNumber = receiptNumbers[0]!;
    const resultRow = page.getByRole('row').filter({ hasText: receiptNumber });
    await resultRow.getByRole('link', { name: /^c[a-z0-9]{20,}$/ }).click();
    await expect(page).toHaveURL(/\/contributions\/[^/]+$/);

    const receiptRow = page.getByRole('row').filter({ hasText: receiptNumber });
    await page.getByRole('button', { name: `Correct receipt ${receiptNumber}` }).click();
    await page.getByRole('menuitem', { name: 'Cancel this receipt' }).click();
    const cancelDialog = page.getByRole('dialog');
    await cancelDialog.getByRole('textbox', { name: 'Reason (required)' }).fill(`E2E cancel ${sfx}`);
    await cancelDialog.getByRole('button', { name: 'Confirm' }).click();
    // live, the modal closes itself after a successful cancel
    await expect(cancelDialog).toBeHidden();
    await expect(receiptRow).toContainText('CANCELLED');
    await expect(receiptRow.getByRole('link', { name: 'View PDF' })).toBeVisible();
    const copyLink = receiptRow.getByRole('link', { name: 'Cancelled copy' });
    await expect(copyLink).toBeVisible();
    await expect(receiptRow.getByText('No Notice of Cancellation yet')).toBeVisible();
    // nothing to email until the notice is generated
    await expect(receiptRow.getByRole('button', { name: 'Email to donor' })).toHaveCount(0);

    // 2. Take the 'Cancelled copy' href (/api/receipts/<id>/cancelled-copy), fetch it with
    //    page.request, and extract text: the stamped receipt stays available on its own.
    const copyHref = (await copyLink.getAttribute('href'))!;
    expect(copyHref).toMatch(/^\/api\/receipts\/[^/]+\/cancelled-copy$/);
    const response = await page.request.get(copyHref);
    expect(response.status()).toBe(200);
    expect(response.headers()['content-type']).toContain('application/pdf');
    const text = await pdfTextFromBuffer(await response.body());
    // every portion (contributor, party, EO) is stamped (EO item 5.2)
    expect(text.split('CANCELLED').length - 1).toBe(3);
    expect(text).toContain(receiptNumber);

    // 3. Generate the Notice of Cancellation (EO item 5.3): Cedar fills the facts, the CFO picks the reason.
    await receiptRow.getByRole('button', { name: 'Generate notice' }).click();
    const noticeDialog = page.getByRole('dialog');
    await expect(noticeDialog.getByRole('heading', { name: `Notice of Cancellation: ${receiptNumber}` })).toBeVisible();
    await expect(noticeDialog).toContainText('Issued by Green Party of Ontario: $50.00 (monetary)');
    await expect(noticeDialog).toContainText(/Signed by .+, party CFO/);
    await noticeDialog.getByLabel('Contribution from an ineligible source').check();
    const explanation = `The contribution came from a corporation. ${sfx}`;
    await noticeDialog.getByRole('textbox', { name: 'Explanation' }).fill(explanation);
    await noticeDialog.getByLabel('A refund cheque is enclosed').check();
    await noticeDialog.getByRole('textbox', { name: 'Reason (required)' }).fill(`E2E notice ${sfx}`);
    await noticeDialog.getByRole('button', { name: 'Generate notice' }).click();
    await expect(noticeDialog).toBeHidden();

    const noticeLink = receiptRow.getByRole('link', { name: 'Notice of Cancellation' });
    await expect(noticeLink).toBeVisible();
    const noticeHref = (await noticeLink.getAttribute('href'))!;
    expect(noticeHref).toMatch(/^\/api\/receipts\/[^/]+\/cancellation-notice$/);
    const noticeText = (await pdfTextFromBuffer(await (await page.request.get(noticeHref)).body())).replace(/\s+/g, ' ');
    for (const expected of [
      'Notice of Cancellation',
      'Name of party Green Party of Ontario',
      donor.name,
      email,
      `Receipt number ${receiptNumber}`,
      'Issued by Green Party of Ontario',
      'Amount of contribution $50.00',
      'Form of contribution Monetary',
      'Date contribution accepted 2024-01-10',
      explanation,
      'Refund cheque',
      'Replacement receipt',
      'Chief financial officer of the party',
    ]) {
      expect(noticeText).toContain(expected);
    }
    expect(noticeText).not.toContain('CANCELLED');

    // 4. Click 'Email to donor'.
    const emailButton = receiptRow.getByRole('button', { name: 'Email to donor' });
    await emailButton.click();
    await emailButton.click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading', { name: `Email the Notice of Cancellation: ${receiptNumber}` })).toBeVisible();
    await expect(dialog).toContainText(`Queues an email to ${email} with the Notice of Cancellation attached`);
    await expect(dialog.getByRole('textbox', { name: 'Subject' })).toHaveValue('Your tax receipt has been cancelled');
    const queue = dialog.getByRole('button', { name: 'Queue email' });
    await expect(queue).toBeDisabled();

    // 5. Fill Letter 'Your receipt was cancelled; the notice is attached.' and reason
    //    'E2E notice', click 'Queue email'.
    const letter = `Your receipt was cancelled; the notice is attached. ${sfx}`;
    await dialog.getByRole('textbox', { name: 'Letter' }).fill(letter);
    await dialog.getByRole('textbox', { name: 'Reason (required)' }).fill(`E2E notice ${sfx}`);
    await expect(queue).toBeEnabled();
    await queue.click();
    await expect(dialog).toBeHidden();
    await expect(receiptRow).toContainText(`queued to ${email}`);
    await expect(receiptRow.getByRole('button', { name: 'Email to donor' })).toHaveCount(0);
    // the row does not refresh by itself, so reload until the background sender has run
    await expect(async () => {
      await page.reload();
      await expect(receiptRow).toHaveText(new RegExp(`sent to ${email.replace(/\./g, '\\.')} \\(simulated\\)`));
    }).toPass({ timeout: 30_000 });
    await signOut(page);

    // 6. Sign in as sysadmin, open /admin/emails, set the Kind filter to 'Cancellation notice' and
    //    Search for the contributor's email.
    await signIn(page, 'sysadmin');
    await page.goto('/admin/emails');
    await page.getByLabel('Kind').selectOption('Cancellation notice');
    await page.getByRole('textbox', { name: 'Search' }).fill(email);
    const emailRow = page.getByRole('row').filter({ hasText: email });
    await expect(emailRow).toHaveCount(1);
    await expect(emailRow).toContainText(donor.name);
    await expect(emailRow).toContainText(`Receipt ${receiptNumber}`);
    await expect(emailRow).toContainText('Your tax receipt has been cancelled');
    await expect(emailRow).toContainText('SENT');
    await expect(emailRow).toContainText('simulated');

    // 7. Click the row.
    await emailRow.click();
    const main = page.getByRole('main');
    await expect(main.getByText('Provider: dev')).toBeVisible();
    await expect(
      main.getByText(`Attached: ${receiptNumber}-notice-of-cancellation.pdf, ${receiptNumber}-cancelled.pdf`),
    ).toBeVisible();
    await expect(main.getByText(`Re: Receipt ${receiptNumber}`)).toBeVisible();
    await expect(main.getByText(letter)).toBeVisible();
  });
});
