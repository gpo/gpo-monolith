import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Card, Group, Loader, Radio, Stack, Text, TextInput } from '@mantine/core';
import { ApiError, api, type ReceiptLayout, type ReceiptSettings } from '../api.js';

const LAYOUTS: { value: ReceiptLayout; label: string; description: string }[] = [
  {
    value: 'LEGACY',
    label: 'Original',
    description: 'The receipt as it has always been printed.',
  },
  {
    value: 'CONTRIBUTOR_TYPE',
    label: 'With contributor type',
    description: 'Adds "Contributor Type: Individual" above the contribution type.',
  },
];

/**
 * Receipt rendering settings (api/src/receipts/settings.ts). A layout change
 * applies to the next receipt PDF rendered (issue, reissue, reprint), never
 * to one already stored. Writes need `settings.administer` and a reason, and
 * are change-logged (subject `ReceiptSettings`).
 */
export function ReceiptSettingsSection() {
  const qc = useQueryClient();
  const [reason, setReason] = useState('');
  const settings = useQuery({
    queryKey: ['receipt-settings'],
    queryFn: api.getReceiptSettings,
  });
  const save = useMutation({
    mutationFn: (layout: ReceiptLayout) => api.setReceiptLayout(layout, reason),
    onSuccess: () => {
      setReason('');
      return qc.invalidateQueries({ queryKey: ['receipt-settings'] });
    },
  });

  if (settings.isLoading) return <Loader />;
  if (settings.isError || !settings.data) {
    return <Alert color="red">Failed to load the receipt settings.</Alert>;
  }

  return (
    <Stack gap="md">
      <Card withBorder>
        <Stack gap="sm">
          <Text fw={600}>Receipt layout</Text>
          <Text size="sm" c="dimmed">
            Applies to receipts rendered from now on, including reissues and reprints. Receipts already issued keep the
            PDF they were issued with.
          </Text>
          <TextInput
            label="Reason (required to change the layout)"
            placeholder="e.g. Elections Ontario evaluation"
            value={reason}
            onChange={(e) => setReason(e.currentTarget.value)}
            maw={480}
          />
          <Radio.Group value={settings.data.receiptLayout} onChange={(value) => save.mutate(value as ReceiptLayout)}>
            <Stack gap="xs">
              {LAYOUTS.map((l) => (
                <Radio
                  key={l.value}
                  value={l.value}
                  label={l.label}
                  description={l.description}
                  disabled={reason.trim().length < 3 || save.isPending}
                />
              ))}
            </Stack>
          </Radio.Group>
          {save.isError && (
            <Alert color="red">{save.error instanceof ApiError ? save.error.message : 'Failed to save.'}</Alert>
          )}
        </Stack>
      </Card>
      <PartyCfoCard settings={settings.data} />
    </Stack>
  );
}

/** The party CFO who signs every Notice of Cancellation, for every entity
 *  (#187). A notice records the name and phone it was signed with, so a
 *  change applies to notices generated from now on. */
function PartyCfoCard({ settings }: { settings: ReceiptSettings }) {
  const qc = useQueryClient();
  const [name, setName] = useState(settings.partyCfoName);
  const [phone, setPhone] = useState(settings.partyCfoPhone);
  const [reason, setReason] = useState('');
  const save = useMutation({
    mutationFn: () =>
      api.setPartyCfoSignatory({
        partyCfoName: name.trim(),
        partyCfoPhone: phone.trim(),
        reason: reason.trim(),
      }),
    onSuccess: () => {
      setReason('');
      return qc.invalidateQueries({ queryKey: ['receipt-settings'] });
    },
  });
  const changed = name.trim() !== settings.partyCfoName || phone.trim() !== settings.partyCfoPhone;

  return (
    <Card withBorder>
      <Stack gap="sm">
        <Text fw={600}>Notice of Cancellation signatory</Text>
        <Text size="sm" c="dimmed">
          The party CFO signs every Notice of Cancellation, for every entity, with the authorized signature the receipts
          print. Their name and phone print on the notice; a notice cannot be generated until both are recorded.
        </Text>
        <Group grow align="flex-start" maw={640}>
          <TextInput label="Party CFO's name" value={name} onChange={(e) => setName(e.currentTarget.value)} />
          <TextInput label="Party CFO's phone" value={phone} onChange={(e) => setPhone(e.currentTarget.value)} />
        </Group>
        <TextInput
          label="Reason (required)"
          value={reason}
          onChange={(e) => setReason(e.currentTarget.value)}
          maw={480}
        />
        {save.isError && (
          <Alert color="red">{save.error instanceof ApiError ? save.error.message : 'Failed to save.'}</Alert>
        )}
        <Group>
          <Button
            onClick={() => save.mutate()}
            loading={save.isPending}
            disabled={!changed || !name.trim() || !phone.trim() || reason.trim().length < 3}
          >
            Save signatory
          </Button>
        </Group>
      </Stack>
    </Card>
  );
}
