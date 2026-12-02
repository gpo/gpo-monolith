import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ContactDetail } from '../api.js';
import { makeRouter } from '../router.js';
import { ME, jsonResponse } from '../test/fixtures.js';

const ADA: ContactDetail = {
  id: 'ct1',
  name: 'Ada Lovelace',
  firstName: 'Ada',
  lastName: 'Lovelace',
  email: 'ada@example.org',
  contributorType: 'INDIVIDUAL',
  contributorId: '10000001',
  address: { housenumber: '12', street: 'Queen St', city: 'Guelph', state: 'ON', postalcode: 'N1H 1A1', country: 'CA' },
  formattedAddress: { line1: '12 Queen St', city: 'Guelph', province: 'ON', postalCode: 'N1H 1A1', country: 'CA' },
  qomonContactId: null,
  qomonCopy: { state: 'PENDING', lastError: null, sentAt: null },
  mergedIntoId: null,
  createdAt: '2026-10-01T12:00:00.000Z',
  updatedAt: '2026-10-01T12:00:00.000Z',
  editable: true,
  contributions: [],
  changeLog: [
    {
      id: 'e1',
      actorUserId: 'u1',
      actorName: 'Terry Tester',
      reason: 'walk-in cheque',
      before: null,
      after: { name: 'Ada Lovelace' },
      at: '2026-10-01T12:00:00.000Z',
      correlationId: 'k1',
    },
  ],
};

let calls: Array<{ url: string; method?: string; body?: string }> = [];
let me = ME;
let qomonEnabled = false;
let detail: ContactDetail = ADA;

beforeEach(() => {
  calls = [];
  me = ME;
  qomonEnabled = false;
  detail = ADA;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      calls.push({ url: u, method: init?.method, body: init?.body as string | undefined });
      if (u.includes('/auth/me')) return jsonResponse(me);
      if (u.endsWith('/contacts/settings')) return jsonResponse({ qomonEnabled });
      if (u.includes('/contacts?')) return jsonResponse({ data: [{ ...ADA, formattedAddress: ADA.formattedAddress }] });
      if (u.endsWith('/contacts') && init?.method === 'POST') return jsonResponse({ ...ADA, id: 'ct9' }, 201);
      if (u.endsWith('/contacts/ct1') && init?.method === 'PATCH') return jsonResponse(ADA);
      if (u.endsWith('/contacts/ct1/qomon-copy') && init?.method === 'POST') {
        return jsonResponse({ ...ADA, qomonCopy: { state: 'SENT', lastError: null, sentAt: '2026-12-01T12:00:00Z' } });
      }
      if (/\/contacts\/ct\d$/.test(u)) return jsonResponse(detail);
      if (u.endsWith('/receipts') && init?.method === 'POST') {
        return jsonResponse({ id: 'r1', receiptNumber: 'GPO-00402600', amountCents: 7_000, pdfArtifactId: 'a1' }, 201);
      }
      return jsonResponse({ data: [] });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function renderAt(path: string) {
  const router = makeRouter(createMemoryHistory({ initialEntries: [path] }));
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MantineProvider>
      <QueryClientProvider client={qc}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </MantineProvider>,
  );
  return router;
}

function type(label: RegExp, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

test('lists contributors with their addresses', async () => {
  renderAt('/contributors');
  expect(await screen.findByText('Ada Lovelace')).toBeTruthy();
  expect(screen.getByText('12 Queen St, Guelph ON N1H 1A1')).toBeTruthy();
});

test('adds a contributor with a reason, saying the Qomon copy waits while Qomon is off', async () => {
  const router = renderAt('/contributors');
  fireEvent.click(await screen.findByRole('button', { name: 'Add a contributor' }));
  await screen.findByRole('dialog');
  expect(await screen.findByText(/Qomon is off, so its copy will be sent once Qomon is enabled/)).toBeTruthy();

  type(/First name/, 'Ada');
  type(/Last name/, 'Lovelace');
  type(/^Email/, 'ada@example.org');
  type(/^Street$/, 'Queen St');
  type(/^City/, 'Guelph');
  type(/Postal code/, 'N1H 1A1');
  const submit = screen.getByRole('button', { name: 'Add contributor' }) as HTMLButtonElement;
  expect(submit.disabled).toBe(true); // no reason yet
  type(/Reason/, 'walk-in cheque');
  expect(submit.disabled).toBe(false);
  fireEvent.click(submit);

  await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/contacts'))).toBe(true));
  const body = JSON.parse(calls.find((c) => c.method === 'POST')!.body!);
  expect(body).toEqual({
    reason: 'walk-in cheque',
    firstName: 'Ada',
    lastName: 'Lovelace',
    email: 'ada@example.org',
    address: { housenumber: null, street: 'Queen St', city: 'Guelph', state: 'ON', postalcode: 'N1H 1A1', country: 'CA' },
    allowDuplicate: false,
  });
  await waitFor(() => expect(router.state.location.pathname).toBe('/contributors/ct9'));
});

test('holds back a likely duplicate until the operator confirms a different person', async () => {
  let attempts = 0;
  const base = fetch as unknown as (url: string, init?: RequestInit) => Promise<Response>;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/contacts') && init?.method === 'POST') {
        calls.push({ url: String(url), method: 'POST', body: init.body as string });
        attempts += 1;
        return attempts === 1
          ? jsonResponse({ error: 'this may be a contributor already on file: Ada Lovelace (ada@example.org)' }, 409)
          : jsonResponse({ ...ADA, id: 'ct9' }, 201);
      }
      return base(url, init);
    }),
  );
  renderAt('/contributors');
  fireEvent.click(await screen.findByRole('button', { name: 'Add a contributor' }));
  type(/First name/, 'William');
  type(/Last name/, 'King');
  type(/^Email/, 'ada@example.org');
  type(/Reason/, 'spouse of Ada');
  fireEvent.click(screen.getByRole('button', { name: 'Add contributor' }));
  expect(await screen.findByText(/already on file: Ada Lovelace/)).toBeTruthy();

  fireEvent.click(screen.getByLabelText(/different person/));
  fireEvent.click(screen.getByRole('button', { name: 'Add contributor' }));
  await waitFor(() => expect(attempts).toBe(2));
  const posts = calls.filter((c) => c.method === 'POST');
  expect(JSON.parse(posts[0]!.body!).allowDuplicate).toBe(false);
  expect(JSON.parse(posts[1]!.body!).allowDuplicate).toBe(true);
});

test('says a new contributor is saved here first, then copied to Qomon', async () => {
  qomonEnabled = true;
  renderAt('/contributors');
  fireEvent.click(await screen.findByRole('button', { name: 'Add a contributor' }));
  expect(await screen.findByText(/Saved here first, then copied to Qomon/)).toBeTruthy();
});

test('refuses a half-filled address', async () => {
  renderAt('/contributors');
  fireEvent.click(await screen.findByRole('button', { name: 'Add a contributor' }));
  type(/First name/, 'Ada');
  type(/Last name/, 'Lovelace');
  type(/^City/, 'Guelph');
  type(/Reason/, 'walk-in cheque');
  expect(await screen.findByText(/or leave the address blank/)).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Add contributor' }) as HTMLButtonElement).disabled).toBe(true);
});

test('shows a contributor with type, change history, and an edit form', async () => {
  renderAt('/contributors/ct1');
  expect(await screen.findByText('Contributor type: Individual')).toBeTruthy();
  // the history starts collapsed, with the latest change's date in its header
  expect(screen.getByText(/^Last updated /)).toBeTruthy();
  expect(screen.queryByText('walk-in cheque')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Show 1 change' }));
  expect(screen.getByText('walk-in cheque')).toBeTruthy();
  expect(screen.getByText('Terry Tester')).toBeTruthy();
  // a row opens the entry field by field
  fireEvent.click(screen.getByText('walk-in cheque'));
  const entry = await screen.findByRole('dialog', { name: 'Created Contact' });
  expect(within(entry).getByText('Ada Lovelace')).toBeTruthy();
  fireEvent.click(within(entry).getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Created Contact' })).toBeNull());

  fireEvent.click(screen.getByRole('button', { name: 'Edit contributor' }));
  expect(((await screen.findByLabelText(/First name/)) as HTMLInputElement).value).toBe('Ada');
  type(/Last name/, 'King');
  type(/Reason/, 'married name');
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(calls.some((c) => c.method === 'PATCH' && c.url.endsWith('/contacts/ct1'))).toBe(true));
  expect(JSON.parse(calls.find((c) => c.method === 'PATCH')!.body!)).toMatchObject({ lastName: 'King', reason: 'married name' });
});

test('edits a Qomon-linked contributor here, and says the copy waits while Qomon is off', async () => {
  detail = { ...ADA, qomonContactId: '42' };
  renderAt('/contributors/ct1');
  expect(await screen.findByText(/Qomon is off, so the copy will be sent once it is enabled/)).toBeTruthy();
  expect(screen.getByText('Waiting to copy to Qomon')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Edit contributor' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Send to Qomon now' })).toBeNull();
});

test('shows a failed Qomon copy and resends it', async () => {
  qomonEnabled = true;
  detail = { ...ADA, qomonCopy: { state: 'FAILED', lastError: 'connection refused', sentAt: null } };
  renderAt('/contributors/ct1');
  expect(await screen.findByText('The last copy to Qomon failed')).toBeTruthy();
  expect(screen.getByText(/connection refused/)).toBeTruthy();
  fireEvent.click(await screen.findByRole('button', { name: 'Send to Qomon now' }));
  await waitFor(() =>
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/contacts/ct1/qomon-copy'))).toBe(true),
  );
});

test('offers Record payment for the contributor to someone who can enter payments', async () => {
  renderAt('/contributors/ct1');
  expect(await screen.findByRole('link', { name: 'Record payment' })).toHaveAttribute('href', '/payments/new?contactId=ct1');
});

test('shows each payment button only to users with its permission', async () => {
  me = { ...ME, can: { ...ME.can, enterPayments: false, chargeCards: true } };
  renderAt('/contributors/ct1');
  expect(await screen.findByRole('button', { name: 'Make payment' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Record payment' })).toBeNull();
});

test('hides both payment buttons from someone who can do neither', async () => {
  me = { ...ME, can: { ...ME.can, enterPayments: false, chargeCards: false } };
  renderAt('/contributors/ct1');
  expect(await screen.findByText('Contributor type: Individual')).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Record payment' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Make payment' })).toBeNull();
});

test('hides add and edit from a user without contact.manage', async () => {
  me = { ...ME, can: { ...ME.can, addContacts: false, editContacts: false } };
  renderAt('/contributors');
  expect(await screen.findByText('Ada Lovelace')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Add a contributor' })).toBeNull();
});

test('issues one receipt for two contributions that may share it (EO rows 43, 46)', async () => {
  const contribution = (id: string, acceptedAt: string, amountCents: number, goodsServices = false) => ({
    id,
    amountCents,
    acceptedAt,
    status: 'ACTIVE',
    periodId: 67,
    entityKind: 'PARTY',
    ridingNumber: null,
    goodsServices,
    receivedBy: 'GPO',
    leadershipContestantId: null,
    remainingCents: amountCents,
    receipts: [] as Array<{ id: string; receiptNumber: string; status: string }>,
  });
  detail = {
    ...ADA,
    contributions: [
      contribution('k1', '2026-03-01T12:00:00.000Z', 5_000),
      contribution('k2', '2026-04-01T12:00:00.000Z', 2_000),
      contribution('k3', '2026-04-15T12:00:00.000Z', 3_000, true),
    ],
  };
  renderAt('/contributors/ct1');

  const boxes = await screen.findAllByRole('checkbox');
  expect(boxes).toHaveLength(3);
  fireEvent.click(boxes[0]!);
  expect(boxes[2]).toBeDisabled(); // goods and services cannot share a monetary receipt
  fireEvent.click(boxes[1]!);

  expect(await screen.findByText(/One receipt for 2 contributions, totalling \$70\.00/)).toBeTruthy();
  type(/^Reason/, 'donor asked for one receipt');
  fireEvent.click(screen.getByRole('button', { name: 'Issue one receipt' }));

  await waitFor(() => expect(calls.some((c) => c.url.endsWith('/receipts') && c.method === 'POST')).toBe(true));
  const call = calls.find((c) => c.url.endsWith('/receipts') && c.method === 'POST')!;
  expect(JSON.parse(call.body!)).toEqual({
    contributionIds: ['k1', 'k2'],
    reason: 'donor asked for one receipt',
    politicalEntityLabel: 'Green Party of Ontario',
  });
  expect(await screen.findByText(/Issued GPO-00402600/)).toBeTruthy();
});

test("lists each contribution's receipts with their status, a lost one reading LOST (EO row 59)", async () => {
  detail = {
    ...ADA,
    contributions: [
      {
        id: 'k1',
        amountCents: 4_500,
        acceptedAt: '2026-03-01T12:00:00.000Z',
        status: 'ACTIVE',
        periodId: 67,
        entityKind: 'PARTY',
        ridingNumber: null,
        goodsServices: false,
        receivedBy: 'GPO',
        leadershipContestantId: null,
        remainingCents: 0,
        receipts: [{ id: 'r1', receiptNumber: 'GPO-00402601', status: 'LOST' }],
      },
    ],
  };
  renderAt('/contributors/ct1');
  expect(await screen.findByRole('columnheader', { name: 'Receipts' })).toBeTruthy();
  expect(screen.getByText('GPO-00402601 LOST')).toBeTruthy();
});
