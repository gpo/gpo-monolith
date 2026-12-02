// Virtual terminal (#183): take a card payment from the contributor page.
// The e2e api runs the fake card processor (CARD_PROCESSOR defaults to `fake`
// outside production), so no Stripe account is used and nothing is charged.

import { expect, test } from '@playwright/test';
import { signIn } from '../helpers.js';

test.describe('Card payments', () => {
  test('charges a card, then shows a declined card with the fraud and retry warnings', async ({ page }) => {
    const sfx = Date.now().toString(36);
    const lastName = `Cardholder-${sfx}`;

    // 1. Add a contributor to charge.
    await signIn(page, 'admin');
    await page.goto('/contributors');
    await page.getByRole('button', { name: 'Add a contributor' }).click();
    const add = page.getByRole('dialog');
    await add.getByRole('textbox', { name: 'First name' }).fill('Casey');
    await add.getByRole('textbox', { name: 'Last name' }).fill(lastName);
    await add.getByRole('textbox', { name: 'Email' }).fill(`casey.${sfx}@example.test`);
    await add.getByRole('textbox', { name: 'Reason (required)' }).fill('Donor calling in');
    await add.getByRole('button', { name: 'Add contributor' }).click();
    await expect(page.getByRole('heading', { name: `Casey ${lastName}` })).toBeVisible();

    // 2. Both payment buttons are offered; Make payment opens the modal.
    await expect(page.getByRole('link', { name: 'Record payment' })).toBeVisible();
    await page.getByRole('button', { name: 'Make payment' }).click();
    const modal = page.getByRole('dialog');
    await expect(modal.getByText('Test mode: no card is charged')).toBeVisible();
    await expect(modal.getByText('Remaining contribution room for 2026')).toBeVisible();

    // 3. Pick the party and an amount over the room: refused in the form.
    await modal.getByLabel('Give to').selectOption('PARTY');
    await modal.getByRole('textbox', { name: 'Amount ($)' }).fill('6000');
    await expect(modal.getByText("More than the donor's remaining room of $5,000.00")).toBeVisible();
    await expect(modal.getByRole('button', { name: 'Continue to card' })).toBeDisabled();

    // 4. A valid amount: the payment is saved pending, then charged.
    await modal.getByRole('textbox', { name: 'Amount ($)' }).fill('75');
    await modal.getByRole('button', { name: 'Continue to card' }).click();
    await expect(modal.getByLabel('Name on the card')).toHaveValue(`Casey ${lastName}`);
    await modal.getByRole('button', { name: 'Charge $75.00' }).click();
    await expect(modal.getByText('Payment received')).toBeVisible();
    await modal.getByRole('button', { name: 'Done' }).click();
    await expect(page.getByRole('cell', { name: 'ACTIVE' })).toBeVisible();

    // 5. Room now counts it; a fraud decline shows both warnings and voids the attempt.
    await page.getByRole('button', { name: 'Make payment' }).click();
    await modal.getByLabel('Give to').selectOption('PARTY');
    await expect(modal.getByText("At most $4,925.00, the donor's remaining room")).toBeVisible();
    await modal.getByRole('textbox', { name: 'Amount ($)' }).fill('20');
    await modal.getByRole('button', { name: 'Continue to card' }).click();
    await modal.getByLabel('Test card').selectOption('pm_card_chargeDeclinedFraudulent');
    await modal.getByRole('button', { name: 'Charge $20.00' }).click();
    await expect(modal.getByText('Card declined')).toBeVisible();
    await expect(modal.getByText('Decline reason: fraudulent')).toBeVisible();
    await expect(modal.getByText('Do not share these details')).toBeVisible();
    await expect(modal.getByText('Do not retry over and over')).toBeVisible();
    await modal.getByRole('button', { name: 'Close' }).click();
    await expect(page.getByRole('cell', { name: 'VOIDED' })).toBeVisible();
  });
});
