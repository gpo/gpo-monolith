import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { Alert, Badge, Button, Card, Group, Loader, Stack, Table, Text, TextInput } from '@mantine/core';
import { api, type FormattedAddress, type QomonCopyStatus } from '../api.js';
import { ChangeHistoryCard, ChangeHistoryTable } from '../components/change-history.js';
import { CardPaymentModal } from '../components/card-payment-modal.js';
import { ContactFormModal } from '../components/contact-form-modal.js';
import { ContributorContributions } from '../components/contributor-contributions.js';
import { PageHeader } from '../components/PageHeader.js';

/**
 * Contributors (EO evaluation rows 20 to 23): find a contributor, add one,
 * and see and edit one's details with their change history. Cedar is the
 * system of record (#159); the detail page shows whether Qomon's read-only
 * copy has caught up.
 */

function formatAddress(a: FormattedAddress | null | undefined): string {
  if (!a) return '';
  return `${a.line1}, ${a.city} ${a.province} ${a.postalCode}`;
}

const COPY_BADGE: Record<QomonCopyStatus['state'], { color: string; label: string }> = {
  SENT: { color: 'green', label: 'Copied to Qomon' },
  PENDING: { color: 'yellow', label: 'Waiting to copy to Qomon' },
  FAILED: { color: 'red', label: 'Qomon copy failed' },
};

export function QomonCopyBadge({ copy }: { copy: QomonCopyStatus | null }) {
  if (!copy) return null;
  const { color, label } = COPY_BADGE[copy.state];
  return (
    <Badge variant="light" color={color}>
      {label}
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
  const settings = useQuery({ queryKey: ['contact-settings'], queryFn: api.contactSettings });
  const qc = useQueryClient();
  const resend = useMutation({
    mutationFn: () => api.sendContactQomonCopy(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['contact', id] }),
  });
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

      <Card withBorder>
        <Stack gap="xs">
          <Group gap="xs">
            <Text fw={600}>Details</Text>
            <QomonCopyBadge copy={c.qomonCopy} />
          </Group>
          <Group grow>
            <Text>First name: {c.firstName ?? '—'}</Text>
            <Text>Last name: {c.lastName ?? '—'}</Text>
            <Text>Contributor type: Individual</Text>
          </Group>
          <Group grow>
            <Text>Email: {c.email ?? '—'}</Text>
            <Text>Contributor id: {c.contributorId}</Text>
            <Text>Qomon contact: {c.qomonContactId ?? 'none yet'}</Text>
          </Group>
          <Text size="sm" c={c.formattedAddress ? undefined : 'orange'}>
            Address:{' '}
            {c.formattedAddress
              ? `${formatAddress(c.formattedAddress)}, ${c.formattedAddress.country}`
              : 'none on file; a receipt cannot be issued until one is added'}
          </Text>
          <Text size="xs" c="dimmed">
            This record is kept here; Qomon holds a read-only copy, and nothing changed in Qomon changes it.
            {c.qomonCopy?.sentAt && ` Last copied to Qomon ${new Date(c.qomonCopy.sentAt).toLocaleString()}.`}
            {c.qomonCopy?.state === 'PENDING' &&
              settings.data &&
              !settings.data.qomonEnabled &&
              ' Qomon is off, so the copy will be sent once it is enabled.'}
          </Text>
          {c.qomonCopy?.state === 'FAILED' && c.qomonCopy.lastError && (
            <Alert color="red" variant="light" title="The last copy to Qomon failed">
              {c.qomonCopy.lastError}. It is retried after each Qomon sweep.
            </Alert>
          )}
          {me.data?.can.editContacts &&
            settings.data?.qomonEnabled &&
            c.qomonCopy &&
            c.qomonCopy.state !== 'SENT' &&
            !c.mergedIntoId && (
              <Group>
                <Button size="xs" variant="light" loading={resend.isPending} onClick={() => resend.mutate()}>
                  Send to Qomon now
                </Button>
                {resend.isError && (
                  <Text size="xs" c="red">
                    {resend.error.message}
                  </Text>
                )}
              </Group>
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
