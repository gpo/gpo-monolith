import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Badge, Button, Card, Checkbox, Group, Loader, PasswordInput, Stack, Text, TextInput } from '@mantine/core';
import { ApiError, api, type QomonSettingsInput } from '../api.js';

/**
 * The party-level Qomon space (api/src/qomon/settings.ts). Off until a
 * system administrator enables it here with an API key; nothing in the
 * environment turns it on. The key is write-only: the page shows only
 * whether one is on file. Saves need a reason and are change-logged
 * (subject `QomonSettings`), without the key.
 */
export function QomonSettingsSection() {
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ['qomon-settings'], queryFn: api.getQomonSettings, retry: false });
  const [enabled, setEnabled] = useState(false);
  const [apiBase, setApiBase] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [reason, setReason] = useState('');

  useEffect(() => {
    if (!settings.data) return;
    setEnabled(settings.data.enabled);
    setApiBase(settings.data.apiBase);
  }, [settings.data]);

  const save = useMutation({
    mutationFn: (input: QomonSettingsInput) => api.setQomonSettings(input),
    onSuccess: () => {
      setApiKey('');
      setReason('');
      // whether contributor copies go to Qomon follows this setting (#159)
      return Promise.all([
        qc.invalidateQueries({ queryKey: ['qomon-settings'] }),
        qc.invalidateQueries({ queryKey: ['contact-settings'] }),
        qc.invalidateQueries({ queryKey: ['qomon-copy'] }),
      ]);
    },
  });

  if (settings.isLoading) return <Loader />;
  if (settings.error instanceof ApiError && settings.error.status === 403) {
    return <Alert color="blue">Only a system administrator can see and change the Qomon settings.</Alert>;
  }
  if (settings.isError || !settings.data) return <Alert color="red">Failed to load the Qomon settings.</Alert>;

  const s = settings.data;
  const changed = enabled !== s.enabled || apiBase.trim() !== s.apiBase || apiKey.trim().length > 0;
  const keyMissing = enabled && !s.apiKeySet && apiKey.trim().length === 0;

  function submit() {
    save.mutate({
      ...(enabled !== s.enabled ? { enabled } : {}),
      ...(apiBase.trim() !== s.apiBase ? { apiBase: apiBase.trim() } : {}),
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      reason: reason.trim(),
    });
  }

  return (
    <Card withBorder>
      <Stack gap="sm">
        <Group justify="space-between">
          <Text fw={600}>Qomon (party space)</Text>
          <Badge color={s.enabled ? 'green' : 'gray'} size="lg">
            {s.enabled ? 'Enabled' : 'Off'}
          </Badge>
        </Group>
        <Text size="sm" c="dimmed">
          This tool is the system of record for contributors; Qomon gets a read-only copy. While Qomon
          is off, contributors are saved here and their copies wait, and the party mirror sweep does not
          run. Enabled, a contributor added or edited here is saved first and then copied to Qomon.
          Nothing changed in Qomon changes a contributor here. Ridings with their own space are set up
          under Ridings.
        </Text>
        <Checkbox
          label="Enabled"
          checked={enabled}
          onChange={(e) => setEnabled(e.currentTarget.checked)}
        />
        <TextInput
          label="API base URL"
          value={apiBase}
          onChange={(e) => setApiBase(e.currentTarget.value)}
          maw={480}
        />
        <PasswordInput
          label="API key"
          description={
            s.apiKeySet
              ? 'A key is on file. It is never shown; enter a new one to replace it.'
              : 'No key on file.'
          }
          value={apiKey}
          onChange={(e) => setApiKey(e.currentTarget.value)}
          autoComplete="off"
          maw={480}
        />
        <TextInput
          label="Reason (required)"
          placeholder="e.g. connect the party space"
          value={reason}
          onChange={(e) => setReason(e.currentTarget.value)}
          maw={480}
        />
        {keyMissing && <Alert color="yellow">Enter an API key to enable Qomon.</Alert>}
        <Group>
          <Button
            onClick={submit}
            loading={save.isPending}
            disabled={!changed || keyMissing || reason.trim().length < 3}
          >
            Save
          </Button>
        </Group>
        {save.isError && (
          <Alert color="red">{save.error instanceof ApiError ? save.error.message : 'Failed to save.'}</Alert>
        )}
        <QomonCopyBacklog />
      </Stack>
    </Card>
  );
}

/** How many contributors Qomon has not caught up with, and a way to send
 *  them now rather than after the next party sweep (#159). */
function QomonCopyBacklog() {
  const qc = useQueryClient();
  const backlog = useQuery({ queryKey: ['qomon-copy'], queryFn: api.qomonCopyBacklog, retry: false });
  const send = useMutation({
    mutationFn: api.sendPendingQomonCopies,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['qomon-copy'] }),
  });
  if (!backlog.data) return null;
  const { qomonEnabled, pending, failed } = backlog.data;
  return (
    <Stack gap="xs" mt="sm">
      <Text fw={600} size="sm">
        Contributor copies
      </Text>
      <Text size="sm">
        {pending + failed === 0
          ? 'Qomon holds a current copy of every contributor.'
          : `${pending} waiting to be copied to Qomon, ${failed} whose last copy failed.`}{' '}
        {qomonEnabled ? 'They are retried after each party sweep.' : 'They are sent once Qomon is enabled.'}
      </Text>
      {qomonEnabled && pending + failed > 0 && (
        <Group>
          <Button size="xs" variant="light" loading={send.isPending} onClick={() => send.mutate()}>
            Send waiting copies now
          </Button>
        </Group>
      )}
      {send.data && (
        <Text size="sm" c={send.data.failed > 0 ? 'orange' : 'dimmed'}>
          Sent {send.data.sent} of {send.data.attempted}.
          {send.data.failures.slice(0, 5).map((f) => ` ${f.name} (${f.contributorId}): ${f.error}.`)}
        </Text>
      )}
      {send.isError && <Alert color="red">{send.error.message}</Alert>}
    </Stack>
  );
}
