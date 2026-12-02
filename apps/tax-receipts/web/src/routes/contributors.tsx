import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { Alert, Badge, Button, Card, Group, Loader, Stack, Table, Text, TextInput } from '@mantine/core';
import { api, type ContactSource, type FormattedAddress } from '../api.js';
import { ChangeHistoryCard, ChangeHistoryTable } from '../components/change-history.js';
import { CardPaymentModal } from '../components/card-payment-modal.js';
import { ContactFormModal, ownershipNote } from '../components/contact-form-modal.js';
import { ContributorContributions } from '../components/contributor-contributions.js';
import { PageHeader } from '../components/PageHeader.js';

/**
 * Contributors (D13; EO evaluation rows 20 to 23): find a contributor, add
 * one, and see and edit one's details with their change history. Where a
 * record lives (Qomon or this tool) is shown on every row.
 */

function formatAddress(a: FormattedAddress | null | undefined): string {
  if (!a) return '';
  return `${a.line1}, ${a.city} ${a.province} ${a.postalCode}`;
}

export function SourceBadge({ source }: { source: ContactSource }) {
  return source === 'qomon' ? (
    <Badge variant="light" color="blue">
      Qomon
    </Badge>
  ) : (
    <Badge variant="light" color="gray">
      This tool
    </Badge>
  );
}

export function ContributorsPage() {
  const me = useQuery({ queryKey: ['me'], queryFn: api.me });
  const navigate = useNavigate();
  const [search, setSearch] = useState('');
  const [adding, setAdding] = useState(false);
  const query = search.trim();
  const list = useQuery({
    queryKey: ['contacts', query],
    queryFn: () => api.listContacts({ query: query.length >= 2 ? query : undefined }),
  });

  return (
    <Stack gap="lg">
      <Group justify="space-between" align="flex-end">
        <PageHeader title="Contributors" backTo="/" backLabel="Back to dashboard" />
        {me.data?.can.addContacts && <Button onClick={() => setAdding(true)}>Add a contributor</Button>}
      </Group>

      <TextInput
        label="Search"
        placeholder="Name or email (two letters or more)"
        value={search}
        onChange={(e) => setSearch(e.currentTarget.value)}
        maw={400}
      />

      {list.isLoading ? (
        <Loader />
      ) : list.isError ? (
        <Text c="red">Failed to load contributors.</Text>
      ) : (
        <Table striped highlightOnHover withTableBorder>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Name</Table.Th>
              <Table.Th>Email</Table.Th>
              <Table.Th>Address</Table.Th>
              <Table.Th>Kept in</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {list.data?.data.map((c) => (
              <Table.Tr key={c.id}>
                <Table.Td>
                  <Link to="/contributors/$id" params={{ id: c.id }}>
                    {c.name}
                  </Link>
                </Table.Td>
                <Table.Td>{c.email ?? '—'}</Table.Td>
                <Table.Td>
                  {c.formattedAddress ? (
                    formatAddress(c.formattedAddress)
                  ) : (
                    <Text span size="sm" c="orange">
                      no address
                    </Text>
                  )}
                </Table.Td>
                <Table.Td>
                  <SourceBadge source={c.qomonContactId === null ? 'tool' : 'qomon'} />
                </Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      )}
      {list.data?.data.length === 0 && (
        <Text c="dimmed" ta="center">
          No contributors match.
        </Text>
      )}

      {adding && (
        <ContactFormModal
          contact={null}
          onClose={() => setAdding(false)}
          onSaved={(saved) => void navigate({ to: '/contributors/$id', params: { id: saved.id } })}
        />
      )}
    </Stack>
  );
}

export function ContributorDetailPage({ id }: { id: string }) {
  const me = useQuery({ queryKey: ['me'], queryFn: api.me });
  const detail = useQuery({ queryKey: ['contact', id], queryFn: () => api.getContact(id) });
  const [editing, setEditing] = useState(false);
  const [charging, setCharging] = useState(false);

  if (detail.isLoading) return <Loader />;
  if (detail.isError || !detail.data) return <Text c="red">Contributor not found.</Text>;
  const c = detail.data;

  return (
    <Stack gap="lg">
      <Group justify="space-between" align="flex-end">
        <PageHeader title={c.name} backTo="/contributors" backLabel="Back to contributors" />
        <Group gap="sm">
          {/* Record payment: money already received, such as a cheque.
              Make payment: charge a card through Stripe (#183). */}
          {me.data?.can.enterPayments && !c.mergedIntoId && (
            <Link to="/payments/new" search={{ contactId: c.id }}>
              <Button variant="light">Record payment</Button>
            </Link>
          )}
          {me.data?.can.chargeCards && !c.mergedIntoId && (
            <Button variant="light" onClick={() => setCharging(true)}>
              Make payment
            </Button>
          )}
          {me.data?.can.editContacts && c.editable && !c.mergedIntoId && (
            <Button onClick={() => setEditing(true)}>Edit contributor</Button>
          )}
        </Group>
      </Group>

      {c.mergedIntoId && (
        <Alert color="orange">
          This contributor was merged into{' '}
          <Link to="/contributors/$id" params={{ id: c.mergedIntoId }}>
            another record
          </Link>
          ; edit that one instead.
        </Alert>
      )}
      {!c.editable && (
        <Alert color="gray">
          This is a Qomon contact and Qomon is not connected here, so it cannot be edited in this tool.
        </Alert>
      )}

      <Card withBorder>
        <Stack gap="xs">
          <Group gap="xs">
            <Text fw={600}>Details</Text>
            <SourceBadge source={c.source} />
          </Group>
          <Group grow>
            <Text>First name: {c.firstName ?? '—'}</Text>
            <Text>Last name: {c.lastName ?? '—'}</Text>
            <Text>Contributor type: Individual</Text>
          </Group>
          <Group grow>
            <Text>Email: {c.email ?? '—'}</Text>
            <Text>Contributor id: {c.contributorId}</Text>
            <Text>Qomon contact: {c.qomonContactId ?? 'none (kept in this tool)'}</Text>
          </Group>
          <Text size="sm" c={c.formattedAddress ? undefined : 'orange'}>
            Address:{' '}
            {c.formattedAddress
              ? `${formatAddress(c.formattedAddress)}, ${c.formattedAddress.country}`
              : 'none on file; a receipt cannot be issued until one is added'}
          </Text>
          {(ownershipNote('edit', c.source) || c.lastSyncedAt) && (
            <Text size="xs" c="dimmed">
              {ownershipNote('edit', c.source)}
              {c.lastSyncedAt && ` Last copied from Qomon ${new Date(c.lastSyncedAt).toLocaleString()}.`}
            </Text>
          )}
        </Stack>
      </Card>

      <ContributorContributions
        contactId={c.id}
        contributions={c.contributions}
        canIssue={(me.data?.can.issueReceipts ?? false) && !c.mergedIntoId}
      />

      <ChangeHistoryCard entries={c.changeLog}>
        <ChangeHistoryTable entries={c.changeLog} subjectType="Contact" />
      </ChangeHistoryCard>

      {editing && <ContactFormModal contact={c} onClose={() => setEditing(false)} />}
      {charging && <CardPaymentModal contact={c} onClose={() => setCharging(false)} />}
    </Stack>
  );
}
