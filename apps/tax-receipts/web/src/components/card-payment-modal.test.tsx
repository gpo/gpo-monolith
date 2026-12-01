import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { CardPaymentView, ChargeOptions, ContactDetail } from '../api.js';
import { jsonResponse } from '../test/fixtures.js';
import { CardPaymentModal, FRAUD_WARNING, RETRY_WARNING } from './card-payment-modal.js';

const CONTACT = {
  id: 'ct1',
  name: 'Ada Lovelace',
  firstName: 'Ada',
  lastName: 'Lovelace',
  email: 'ada@example.org',
  contributorType: 'INDIVIDUAL',
  contributorId: '10000001',
  address: null,
  formattedAddress: null,
  qomonContactId: null,
  source: 'tool',
  lastSyncedAt: null,
  mergedIntoId: null,
  createdAt: '2026-10-01T12:00:00.000Z',
  updatedAt: '2026-10-01T12:00:00.000Z',
  editable: true,
  contributions: [],
  changeLog: [],
} satisfies ContactDetail;

const OPTIONS: ChargeOptions = {
  contact: {
    id: 'ct1',
    name: 'Ada Lovelace',
    email: 'ada@example.org',
    contributorId: '10000001',
    formattedAddress: null,
    mergedIntoId: null,
  },
  year: 2026,
  options: [
    {
      key: 'PARTY',
      entityKind: 'PARTY',
      ridingNumber: null,
      leadershipContestantId: null,
      label: 'Green Party of Ontario',
      periodId: 67,
      periodName: '2026 Annual',
      monthlyAllowed: true,
      room: { bucket: 'PARTY', limitCents: 500_000, givenCents: 480_000, roomCents: 20_000 },
      monthlyCapCents: 41_666,
    },
  ],
  summary: [
    { label: 'Party', room: { bucket: 'PARTY', limitCents: 500_000, givenCents: 480_000, roomCents: 20_000 } },
    { label: 'Each constituency association', room: { bucket: 'CA', limitCents: 342_500, givenCents: 0, roomCents: 342_500 } },
  ],
};

const PENDING: CardPaymentView = {
  id: 'cp1',
  paymentId: 'p1',
  status: 'PENDING',
  frequency: 'ONE_TIME',
  processorMode: 'fake',
  stripePaymentIntentId: 'pi_fake_1',
  stripeChargeId: null,
  cardholderName: null,
  cardholderMismatch: false,
  failureCode: null,
  declineCode: null,
  failureMessage: null,
  fraud: false,
  amountCents: 15_000,
  createdAt: '2026-06-15T16:00:00.000Z',
  settledAt: null,
};

let calls: Array<{ url: string; method?: string; body?: string }> = [];
let confirmReply: unknown;

beforeEach(() => {
  calls = [];
  confirmReply = { cardPayment: { ...PENDING, status: 'SUCCEEDED', stripeChargeId: 'ch_1' }, failure: null };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      calls.push({ url: u, method: init?.method, body: init?.body as string | undefined });
      if (u.endsWith('/card-payments/config')) return jsonResponse({ enabled: true, mode: 'fake', publishableKey: null });
      if (u.endsWith('/contacts/ct1/card-payment-options')) return jsonResponse(OPTIONS);
      if (u.endsWith('/card-payments') && init?.method === 'POST') {
        return jsonResponse({ cardPayment: PENDING, option: OPTIONS.options[0] }, 201);
      }
      if (u.endsWith('/card-payments/cp1/confirm')) return jsonResponse(confirmReply);
      return jsonResponse({}, 404);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderModal() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MantineProvider>
      <QueryClientProvider client={qc}>
        <CardPaymentModal contact={CONTACT} onClose={() => {}} />
      </QueryClientProvider>
    </MantineProvider>,
  );
}

async function fillDetails(amount: string) {
  fireEvent.change(await screen.findByLabelText(/Give to/), { target: { value: 'PARTY' } });
  fireEvent.change(screen.getByLabelText(/Amount/), { target: { value: amount } });
}

test('shows the donor, their room for every category, and flags a missing address', async () => {
  renderModal();
  expect(await screen.findByText('Remaining contribution room for 2026')).toBeTruthy();
  expect(screen.getByText('Party')).toBeTruthy();
  expect(screen.getByText('Each constituency association')).toBeTruthy();
  expect(screen.getByText('Address: none on file')).toBeTruthy();
  expect(screen.getByText(/Test mode: no card is charged/)).toBeTruthy();
});

test('will not take an amount over the room for the chosen entity', async () => {
  renderModal();
  await fillDetails('250');
  expect(await screen.findByText("More than the donor's remaining room of $200.00")).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Continue to card' })).toBeDisabled();
});

test('saves a pending payment, then charges the card and reports success', async () => {
  renderModal();
  await fillDetails('150');
  fireEvent.click(screen.getByRole('button', { name: 'Continue to card' }));
  const start = await waitFor(() => {
    const c = calls.find((x) => x.url.endsWith('/card-payments') && x.method === 'POST');
    expect(c).toBeTruthy();
    return c!;
  });
  expect(JSON.parse(start.body!)).toEqual({ contactId: 'ct1', optionKey: 'PARTY', amountCents: 15_000, frequency: 'ONE_TIME' });

  fireEvent.click(await screen.findByRole('button', { name: 'Charge $150.00' }));
  expect(await screen.findByText('Payment received')).toBeTruthy();
  const confirm = calls.find((x) => x.url.endsWith('/card-payments/cp1/confirm'))!;
  expect(JSON.parse(confirm.body!)).toEqual({ paymentMethodId: 'pm_card_visa', cardholderName: 'Ada Lovelace' });
});

test('a fraud decline shows the full details with the fraud and retry warnings', async () => {
  confirmReply = {
    cardPayment: { ...PENDING, status: 'DECLINED', declineCode: 'fraudulent', failureCode: 'card_declined', fraud: true },
    failure: { type: 'card_error', code: 'card_declined', declineCode: 'fraudulent', message: 'Your card was declined.', fraud: true },
  };
  renderModal();
  await fillDetails('150');
  fireEvent.click(screen.getByRole('button', { name: 'Continue to card' }));
  fireEvent.change(await screen.findByLabelText('Test card'), { target: { value: 'pm_card_chargeDeclinedFraudulent' } });
  fireEvent.click(screen.getByRole('button', { name: 'Charge $150.00' }));
  expect(await screen.findByText('Card declined')).toBeTruthy();
  expect(screen.getByText('Decline reason: fraudulent')).toBeTruthy();
  expect(screen.getByText(FRAUD_WARNING)).toBeTruthy();
  expect(screen.getByText(RETRY_WARNING)).toBeTruthy();
});
