import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Card, Group, Loader, Modal, NativeSelect, NumberInput, Stack, Table, Text, TextInput } from '@mantine/core';
import { api, ApiError, type RecipientNames } from '../api.js';

/**
 * Recipient names (#185): the legal names receipts print for the party's
 * constituency associations and its candidates' campaigns, in the format GPO
 * files with EO. A receipt's recipient comes from its contribution and is
 * never typed while issuing, so a receipt for an association or campaign
 * whose name is missing here cannot be issued. Each change takes a reason and
 * is change-logged; a receipt already issued keeps the name it printed.
 */

type Editing =
  | { kind: 'association'; ridingNumber: number; ridingName: string | null; name: string | null }
  | { kind: 'campaign'; periodId: number | null; ridingNumber: number | null; name: string | null };

export function RecipientNamesSection() {
  const names = useQuery({ queryKey: ['recipient-names'], queryFn: api.listRecipientNames });
  const [editing, setEditing] = useState<Editing | null>(null);

  if (names.isLoading) return <Loader />;
  if (names.isError || !names.data) return <Alert color="red">Failed to load recipient names.</Alert>;
  const missing = names.data.associations.filter((a) => a.name === null).length;

  return (
    <Stack gap="md">
      <Card withBorder>
        <Stack gap="sm">
          <Text fw={600}>Constituency associations</Text>
          <Text size="sm" c="dimmed">
            The legal name each association receipt prints, as GPO files it with EO (for example{' '}
            <code>084 Parry Sound Muskoka</code>). Party receipts print “Green Party of Ontario”, and leadership receipts
            print the contestant’s name.
            {missing > 0 ? ` ${missing} riding(s) have no name yet; their association receipts cannot be issued.` : ''}
          </Text>
          <AssociationTable rows={names.data.associations} onEdit={setEditing} />
        </Stack>
      </Card>
      <Card withBorder>
        <Stack gap="sm">
          <Group justify="space-between">
            <Text fw={600}>Campaigns</Text>
            <Button
              size="xs"
              onClick={() => setEditing({ kind: 'campaign', periodId: null, ridingNumber: null, name: null })}
            >
              New campaign name
            </Button>
          </Group>
          <Text size="sm" c="dimmed">
            The legal name each campaign receipt prints, for one riding in one election (for example{' '}
            <code>047 - Campaign to Elect Aislinn Clancy - 2025</code>).
          </Text>
          <CampaignTable rows={names.data.campaigns} onEdit={setEditing} />
        </Stack>
      </Card>
      {editing && <RecipientNameModal editing={editing} onClose={() => setEditing(null)} />}
    </Stack>
  );
}

function AssociationTable({
  rows,
  onEdit,
}: {
  rows: RecipientNames['associations'];
  onEdit: (e: Editing) => void;
}) {
  if (rows.length === 0) return <Text c="dimmed">No ridings yet; add them under Ridings.</Text>;
  return (
    <Table>
      <Table.Thead>
        <Table.Tr>
          <Table.Th>Riding</Table.Th>
          <Table.Th>Legal name</Table.Th>
          <Table.Th />
        </Table.Tr>
      </Table.Thead>
      <Table.Tbody>
        {rows.map((a) => (
          <Table.Tr key={a.ridingNumber}>
            <Table.Td>
              {String(a.ridingNumber).padStart(3, '0')} {a.ridingName ?? ''}
            </Table.Td>
            <Table.Td>{a.name ?? <Text c="red" size="sm">not recorded</Text>}</Table.Td>
            <Table.Td ta="right">
              <Button
                size="xs"
                variant="subtle"
                aria-label={`Edit association name for riding ${a.ridingNumber}`}
                onClick={() => onEdit({ kind: 'association', ...a })}
              >
                Edit
              </Button>
            </Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

function CampaignTable({ rows, onEdit }: { rows: RecipientNames['campaigns']; onEdit: (e: Editing) => void }) {
  if (rows.length === 0) return <Text c="dimmed">None yet.</Text>;
  return (
    <Table>
      <Table.Thead>
        <Table.Tr>
          <Table.Th>Election</Table.Th>
          <Table.Th>Riding</Table.Th>
          <Table.Th>Legal name</Table.Th>
          <Table.Th />
        </Table.Tr>
      </Table.Thead>
      <Table.Tbody>
        {rows.map((c) => (
          <Table.Tr key={`${c.periodId}:${c.ridingNumber}`}>
            <Table.Td>{c.periodName}</Table.Td>
            <Table.Td>
              {String(c.ridingNumber).padStart(3, '0')} {c.ridingName ?? ''}
            </Table.Td>
            <Table.Td>{c.name}</Table.Td>
            <Table.Td ta="right">
              <Button
                size="xs"
                variant="subtle"
                aria-label={`Edit campaign name for riding ${c.ridingNumber} in ${c.periodName}`}
                onClick={() => onEdit({ kind: 'campaign', periodId: c.periodId, ridingNumber: c.ridingNumber, name: c.name })}
              >
                Edit
              </Button>
            </Table.Td>
          </Table.Tr>
        ))}
      </Table.Tbody>
    </Table>
  );
}

function RecipientNameModal({ editing, onClose }: { editing: Editing; onClose: () => void }) {
  const qc = useQueryClient();
  const periods = useQuery({ queryKey: ['admin-periods'], queryFn: api.listPeriods });
  const elections = (periods.data?.data ?? []).filter((p) => p.kind !== 'ANNUAL');
  const isNew = editing.kind === 'campaign' && editing.periodId === null;
  const [name, setName] = useState(editing.name ?? '');
  const [periodId, setPeriodId] = useState<string>(
    editing.kind === 'campaign' && editing.periodId !== null ? String(editing.periodId) : '',
  );
  const [ridingNumber, setRidingNumber] = useState<number | ''>(
    editing.kind === 'campaign' ? (editing.ridingNumber ?? '') : editing.ridingNumber,
  );
  const [reason, setReason] = useState('');

  const save = useMutation({
    mutationFn: () =>
      editing.kind === 'association'
        ? api.setAssociationName(editing.ridingNumber, { name: name.trim(), reason: reason.trim() })
        : api.setCampaignName(Number(periodId), Number(ridingNumber), { name: name.trim(), reason: reason.trim() }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['recipient-names'] });
      onClose();
    },
  });

  const title =
    editing.kind === 'association'
      ? `Association name: riding ${String(editing.ridingNumber).padStart(3, '0')}${editing.ridingName ? ` ${editing.ridingName}` : ''}`
      : isNew
        ? 'New campaign name'
        : 'Campaign name';
  const complete =
    name.trim().length > 0 &&
    reason.trim().length >= 3 &&
    (editing.kind === 'association' || (periodId !== '' && ridingNumber !== ''));

  return (
    <Modal opened onClose={onClose} title={title}>
      <Stack gap="sm">
        {editing.kind === 'campaign' && (
          <>
            <NativeSelect
              label="Election"
              disabled={!isNew}
              data={[
                { value: '', label: 'Choose an election period' },
                ...elections.map((p) => ({ value: String(p.id), label: p.name })),
              ]}
              value={periodId}
              onChange={(e) => setPeriodId(e.currentTarget.value)}
            />
            <NumberInput
              label="Riding number"
              disabled={!isNew}
              min={1}
              max={124}
              allowDecimal={false}
              value={ridingNumber}
              onChange={(v) => setRidingNumber(typeof v === 'number' ? v : '')}
            />
          </>
        )}
        <TextInput
          label="Legal name"
          description="Exactly as it should print on receipts and EO reports."
          value={name}
          onChange={(e) => setName(e.currentTarget.value)}
        />
        <TextInput
          label="Reason (required)"
          description="At least 3 characters; recorded in the change log."
          value={reason}
          onChange={(e) => setReason(e.currentTarget.value)}
        />
        <Text size="xs" c="dimmed">
          Receipts already issued keep the name they printed.
        </Text>
        {save.error && (
          <Alert color="red">{save.error instanceof ApiError ? save.error.message : 'Failed to save the name.'}</Alert>
        )}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => save.mutate()} loading={save.isPending} disabled={!complete}>
            Save
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}
