// spec: specs/eo-issue-tax-receipt.md
// seed: tests/seed.spec.ts

import { expect, test } from '@playwright/test';
import { changeField, openChangeEntry, signIn } from '../../helpers.js';
import { addContributor, addPayment, createPeriod, issueSpace, newSuffix, signOut } from './recipe.js';

test.describe('Issue Tax Receipt: corrections', () => {
  test('Row 59: A receipt can be set to LOST (Lost Lena read-only, plus a live lost reprint)', async ({
    page,
  }) => {
    const sfx = newSuffix();

    // 1. Read-only fixture. As cfo open the contributor 'Lost Lena' (9503 PARTY, $45.00) and her
    //    contribution; take the receipt id from the 'View PDF' href. (Nothing is changed.)
    await signIn(page, 'cfo');
    await page.goto('/contributors');
    await page.getByRole('link', { name: 'Lost Lena' }).click();
    await expect(page.getByRole('heading', { name: 'Lost Lena' })).toBeVisible();
    const lenaRow = page.getByRole('row').filter({ hasText: '$45.00' });
    await expect(lenaRow).toContainText('9503');
    await lenaRow.getByRole('link').click();
    await expect(page).toHaveURL(/\/contributions\/[^/]+$/);
    const lenaReceiptRow = page.getByRole('row').filter({ hasText: /GPO-00\d{6}/ });
    await expect(lenaReceiptRow).toHaveCount(1);
    // a lost receipt stays valid and keeps its number; it reads LOST
    await expect(lenaReceiptRow).toContainText('LOST');
    await expect(lenaReceiptRow).not.toContainText('ISSUED');
    const lenaHref = (await lenaReceiptRow.getByRole('link', { name: 'View PDF' }).getAttribute('href'))!;
    const lenaMatch = lenaHref.match(/^\/api\/receipts\/([^/]+)\/pdf$/);
    expect(lenaMatch).not.toBeNull();
    const lenaReceiptId = lenaMatch![1]!;
    await signOut(page);

    // 2. As sysadmin open /admin/change-log, Subject type Receipt, Subject id <receipt id>.
    await signIn(page, 'sysadmin');
    await page.goto('/admin/change-log');
    await page.getByLabel('Subject type').selectOption('Receipt');
    await page.getByRole('textbox', { name: 'Subject id' }).fill(lenaReceiptId);
    // the status entry is summarized by its changed field; its dialog shows ISSUED then LOST
    const lenaLostRow = page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'status', exact: true }) });
    await expect(lenaLostRow).toHaveCount(1);
    const lenaLostDialog = await openChangeEntry(page, lenaLostRow);
    await expect(changeField(lenaLostDialog, 'status').getByRole('cell').nth(2)).toHaveText('ISSUED');
    await expect(changeField(lenaLostDialog, 'status').getByRole('cell').nth(3)).toHaveText('LOST');
    await lenaLostDialog.getByRole('button', { name: 'Close' }).click();
    await expect(lenaLostDialog).toBeHidden();
    // the reprint entry (kind LOST_COPY) is a creation; the kind is in its After column
    const lenaReprintRow = page
      .getByRole('row')
      .filter({ hasText: 'donor reported the receipt lost' })
      .filter({ has: page.getByRole('cell', { name: 'Created', exact: true }) });
    await expect(lenaReprintRow).toHaveCount(1);
    const lenaReprintDialog = await openChangeEntry(page, lenaReprintRow);
    await expect(changeField(lenaReprintDialog, 'kind').getByRole('cell').nth(3)).toHaveText('LOST_COPY');
    await lenaReprintDialog.getByRole('button', { name: 'Close' }).click();
    await expect(lenaReprintDialog).toBeHidden();
    await signOut(page);

    // 3. Live. Recipe R1 to R4 with one $50 payment (own data). On the contribution page open the
    //    receipt's 'Correct' button and choose 'Reprint as a lost-receipt copy'.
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
    const ownReceiptHref = (await resultRow.getByRole('link', { name: 'View PDF' }).getAttribute('href'))!;
    const ownReceiptId = ownReceiptHref.match(/^\/api\/receipts\/([^/]+)\/pdf$/)![1]!;
    await resultRow.getByRole('link', { name: /^c[a-z0-9]{20,}$/ }).click();
    await expect(page).toHaveURL(/\/contributions\/[^/]+$/);

    const correct = page.getByRole('button', { name: `Correct receipt ${receiptNumber}` });
    await correct.click();
    await page.getByRole('menuitem', { name: 'Reprint as a lost-receipt copy' }).click();
    const dialog = page.getByRole('dialog');
    await expect(
      dialog.getByRole('heading', { name: `Reprint as a lost-receipt copy: ${receiptNumber}` }),
    ).toBeVisible();
    await expect(dialog).toContainText('Reprints the receipt unaltered, stamped COPY');
    await expect(dialog).toContainText('It keeps its number, stays valid, and is not cancelled.');
    await expect(dialog).toContainText('Received by: Green Party of Ontario');
    await expect(dialog.getByRole('textbox', { name: /Received-by label/ })).toHaveCount(0);
    const confirm = dialog.getByRole('button', { name: 'Confirm' });
    await expect(confirm).toBeDisabled();

    // 4. Fill reason 'E2E lost' and click Confirm.
    await dialog.getByRole('textbox', { name: 'Reason (required)' }).fill(`E2E lost ${sfx}`);
    await expect(confirm).toBeEnabled();
    await confirm.click();
    await expect(dialog.getByText('Copy generated; the receipt is now LOST.')).toBeVisible();
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(dialog).toBeHidden();
    // the receipt row reads LOST with the same number, and the Cancel / Reissue options remain available
    const contributionUrl = page.url();
    const receiptRow = page.getByRole('row').filter({ hasText: receiptNumber });
    await expect(receiptRow).toContainText('LOST');
    await expect(receiptRow).not.toContainText('ISSUED');
    await correct.click();
    await expect(page.getByRole('menuitem', { name: 'Cancel this receipt' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Reissue this receipt' })).toBeVisible();
    await page.keyboard.press('Escape');

    // the contributor's contributions list the receipt as LOST
    await page.getByRole('link', { name: donor.name }).first().click();
    await expect(page.getByRole('heading', { name: donor.name })).toBeVisible();
    await expect(page.getByText(`${receiptNumber} LOST`)).toBeVisible();

    // the contributions list's Receipt column reads 'lost'
    await page.goto('/contributions');
    await page.getByRole('textbox', { name: 'Donor (name or email)' }).fill(donor.name);
    const listRow = page.getByRole('row').filter({ has: page.getByRole('link', { name: donor.name }) });
    await expect(listRow).toHaveCount(1);
    await expect(listRow.getByText('lost', { exact: true })).toBeVisible();
    await page.goto(contributionUrl);
    await signOut(page);

    // 5. As sysadmin check the change log for the receipt id.
    await signIn(page, 'sysadmin');
    await page.goto('/admin/change-log');
    await page.getByLabel('Subject type').selectOption('Receipt');
    await page.getByRole('textbox', { name: 'Subject id' }).fill(ownReceiptId);
    const lostEntry = page
      .getByRole('row')
      .filter({ hasText: `E2E lost ${sfx}` })
      .filter({ has: page.getByRole('cell', { name: 'status', exact: true }) });
    await expect(lostEntry).toHaveCount(1);
    const lostDialog = await openChangeEntry(page, lostEntry);
    await expect(changeField(lostDialog, 'status').getByRole('cell').nth(2)).toHaveText('ISSUED');
    await expect(changeField(lostDialog, 'status').getByRole('cell').nth(3)).toHaveText('LOST');
  });
});
