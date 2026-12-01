import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Alert, Button, Checkbox, Group, Loader, Menu, Modal, Radio, Stack, Text, Textarea, TextInput } from '@mantine/core';
import { api, ApiError, CANCELLATION_REASON_LABELS, type CancellationReason, type ContributionDetail } from '../api.js';
import { isLiveReceipt } from '../receipt-status.js';

/**
 * Per-receipt correction actions (screens.md screen 8): cancel, reissue, a
 * lost-receipt "Copy" reprint, and the typo-only lightweight reprint. Each is
 * one confirm dialog with a mandatory reason. Whether a change is a spelling
 * fix or material is the server's call: a material one is refused and the
 * operator is pointed at reissue.
 */

type Kind = 'CANCEL' | 'REISSUE' | 'LOST_COPY' | 'CORRECTED';

const TITLES: Record<Kind, string> = {
  CANCEL: 'Cancel this receipt',
  REISSUE: 'Reissue this receipt',
  LOST_COPY: 'Reprint as a lost-receipt copy',
  CORRECTED: 'Fix the spelling of the donor name',
};

const EXPLANATION: Record<Kind, string> = {
  CANCEL:
    'The receipt is cancelled (its number is kept) and a copy stamped CANCELLED is stored. Then generate its Notice of Cancellation for the donor. If it was RTD-reported, a DC-1A is queued.',
  REISSUE:
    'Cancels this receipt and issues a replacement from current data, which says it cancels and replaces this one.',
  LOST_COPY:
    'Reprints the receipt unaltered, stamped COPY on every portion, and marks the original LOST. It keeps its number, stays valid, and is not cancelled.',
  CORRECTED:
    'Regenerates the receipt with the corrected spelling. Only a spelling fix of the same person qualifies; anything else is a reissue. The receipt is not cancelled.',
};

export function ReceiptActions({
  receipt,
  donorName,
  currentRecipient,
  onDone,
}: {
  /** `recipientName` is what the receipt printed (null on one issued before
   *  recipients were recorded) */
  receipt: { id: string; receiptNumber: string; status: string; recipientName: string | null };
  donorName: string;
  /** what a new receipt for the contribution prints today: its name, or why
   *  Cedar has none (#185) */
  currentRecipient: { name: string | null; missing: string | null };
  onDone: () => void;
}) {
  const [kind, setKind] = useState<Kind | null>(null);
  const [reason, setReason] = useState('');
  const [name, setName] = useState(donorName);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const run = useMutation({
    mutationFn: async () => {
      switch (kind) {
        case 'CANCEL':
          await api.cancelReceipt(receipt.id, reason);
          return 'Receipt cancelled.';
        case 'REISSUE': {
          const r = await api.reissueReceipt(receipt.id, { reason });
          return `Reissued as ${r.newReceiptNumber}.`;
        }
        case 'LOST_COPY':
          await api.reprintReceipt(receipt.id, { kind, reason });
          return 'Copy generated; the receipt is now LOST.';
        case 'CORRECTED':
          await api.reprintReceipt(receipt.id, { kind, reason, correctedName: name });
          return 'Reprint generated with the corrected spelling.';
        default:
          throw new Error('choose an action');
      }
    },
    onSuccess: (message) => {
      setError(null);
      setDone(message);
      setReason('');
      onDone();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'That did not work.'),
  });

  if (!isLiveReceipt(receipt.status)) return null;
  // A reissue names the recipient from current data; a reprint keeps the one
  // the receipt printed. Neither is typed (#185).
  const printsRecipient =
    kind === 'REISSUE'
      ? currentRecipient
      : kind === 'LOST_COPY' || kind === 'CORRECTED'
        ? receipt.recipientName
          ? { name: receipt.recipientName, missing: null }
          : currentRecipient
        : null;

  return (
    <>
      <Menu withinPortal>
        <Menu.Target>
          <Button size="compact-xs" variant="light" aria-label={`Correct receipt ${receipt.receiptNumber}`}>
            Correct
          </Button>
        </Menu.Target>
        <Menu.Dropdown>
          {(Object.keys(TITLES) as Kind[]).map((k) => (
            <Menu.Item
              key={k}
              onClick={() => {
                setKind(k);
                setError(null);
                setDone(null);
              }}
            >
              {TITLES[k]}
            </Menu.Item>
          ))}
        </Menu.Dropdown>
      </Menu>
      <Modal opened={kind !== null} onClose={() => setKind(null)} title={kind ? `${TITLES[kind]}: ${receipt.receiptNumber}` : ''}>
        {kind && (
          <Stack gap="sm">
            <Text size="sm">{EXPLANATION[kind]}</Text>
            {kind === 'CORRECTED' && (
              <TextInput label="Corrected name" value={name} onChange={(e) => setName(e.currentTarget.value)} />
            )}
            {printsRecipient?.name && (
              <Text size="sm">
                Received by: <strong>{printsRecipient.name}</strong>
              </Text>
            )}
            {printsRecipient?.missing && <Alert color="red">{printsRecipient.missing}</Alert>}
            <TextInput
              label="Reason (required)"
              value={reason}
              onChange={(e) => setReason(e.currentTarget.value)}
            />
            {error && <Alert color="red">{error}</Alert>}
            {done && <Alert color="green">{done}</Alert>}
            <Group>
              <Button
                onClick={() => run.mutate()}
                loading={run.isPending}
                disabled={
                  reason.trim().length < 3 ||
                  Boolean(printsRecipient?.missing) ||
                  (kind === 'CORRECTED' && name.trim().length === 0)
                }
              >
                Confirm
              </Button>
              <Button variant="subtle" onClick={() => setKind(null)}>
                Close
              </Button>
            </Group>
          </Stack>
        )}
      </Modal>
    </>
  );
}

const DEFAULT_NOTICE_SUBJECT = 'Your tax receipt has been cancelled';

type Cancellation = NonNullable<ContributionDetail['allocations'][number]['receipt']['cancellation']>;

/**
 * A cancelled receipt's two documents (EO evaluation row 62, #187): the
 * stamped CANCELLED copy, stored when it was cancelled, and the Notice of
 * Cancellation, which the party CFO generates on EO's sample form. Anyone who
 * can read the receipt can open both (to print and mail). Someone who can
 * correct receipts can generate the notice (again, to correct it; the newest
 * is the receipt's notice) and email it to the donor, with a letter they
 * write, through the outbox. One live email per receipt; a bounced or failed
 * one can be resent.
 */
export function CancellationNoticeActions({
  receipt,
  donorEmail,
  canSend,
  onDone,
}: {
  receipt: { id: string; receiptNumber: string; cancellation: Cancellation | null };
  donorEmail: string | null;
  canSend: boolean;
  onDone: () => void;
}) {
  const [emailOpened, setEmailOpened] = useState(false);
  const [noticeOpened, setNoticeOpened] = useState(false);
  const [subject, setSubject] = useState(DEFAULT_NOTICE_SUBJECT);
  const [body, setBody] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);

  const send = useMutation({
    mutationFn: () => api.emailCancellationNotice(receipt.id, { reason, subject: subject.trim(), body: body.trim() }),
    onSuccess: () => {
      setError(null);
      setEmailOpened(false);
      setReason('');
      onDone();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : 'That did not work.'),
  });

  const cancellation = receipt.cancellation;
  if (!cancellation) return null;
  const { notice, email } = cancellation;
  const undeliverable = email?.status === 'BOUNCED' || email?.status === 'FAILED';

  return (
    <Group gap="xs" wrap="wrap">
      {cancellation.hasCancelledCopy && (
        <Text component="a" href={api.cancelledCopyUrl(receipt.id)} target="_blank" rel="noreferrer" c="blue" size="sm">
          Cancelled copy
        </Text>
      )}
      {notice ? (
        <Text component="a" href={api.cancellationNoticeUrl(receipt.id)} target="_blank" rel="noreferrer" c="blue" size="sm">
          Notice of Cancellation
        </Text>
      ) : (
        <Text size="xs" c="orange">
          No Notice of Cancellation yet
        </Text>
      )}
      {canSend && (
        <Button size="compact-xs" variant="light" onClick={() => setNoticeOpened(true)}>
          {notice ? 'New notice' : 'Generate notice'}
        </Button>
      )}
      {email && (
        <Text size="xs" c={undeliverable ? 'red' : 'dimmed'}>
          {email.status.toLowerCase()} to {email.toAddress}
          {email.simulated ? ' (simulated)' : ''}
        </Text>
      )}
      {canSend && notice && donorEmail && (!email || undeliverable) && (
        <Button size="compact-xs" variant="light" onClick={() => setEmailOpened(true)}>
          Email to donor
        </Button>
      )}
      {noticeOpened && (
        <NoticeModal
          receiptId={receipt.id}
          receiptNumber={receipt.receiptNumber}
          onClose={() => setNoticeOpened(false)}
          onDone={() => {
            setNoticeOpened(false);
            onDone();
          }}
        />
      )}
      <Modal
        opened={emailOpened}
        onClose={() => setEmailOpened(false)}
        title={`Email the Notice of Cancellation: ${receipt.receiptNumber}`}
      >
        <Stack gap="sm">
          <Text size="sm">
            Queues an email to {donorEmail} with the Notice of Cancellation attached
            {cancellation.hasCancelledCopy ? ', and the stamped cancelled copy' : ''}. The letter opens with the
            donor&apos;s name and the receipt number.
          </Text>
          <TextInput label="Subject" value={subject} onChange={(e) => setSubject(e.currentTarget.value)} />
          <Textarea
            label="Letter"
            autosize
            minRows={4}
            value={body}
            onChange={(e) => setBody(e.currentTarget.value)}
          />
          <TextInput label="Reason (required)" value={reason} onChange={(e) => setReason(e.currentTarget.value)} />
          {error && <Alert color="red">{error}</Alert>}
          <Group>
            <Button
              onClick={() => send.mutate()}
              loading={send.isPending}
              disabled={reason.trim().length < 3 || subject.trim().length === 0 || body.trim().length === 0}
            >
              Queue email
            </Button>
            <Button variant="subtle" onClick={() => setEmailOpened(false)}>
              Close
            </Button>
          </Group>
        </Stack>
      </Modal>
    </Group>
  );
}

function money(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

/** Generates a Notice of Cancellation: Cedar's facts from the receipt are
 *  shown, not typed; the CFO picks the reason and the enclosures. */
function NoticeModal({
  receiptId,
  receiptNumber,
  onClose,
  onDone,
}: {
  receiptId: string;
  receiptNumber: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const draft = useQuery({
    queryKey: ['cancellation-notice-draft', receiptId],
    queryFn: () => api.getCancellationNoticeDraft(receiptId),
  });
  const [category, setCategory] = useState<CancellationReason | ''>('');
  const [explanation, setExplanation] = useState('');
  const [refund, setRefund] = useState(false);
  const [replacement, setReplacement] = useState<boolean | null>(null);
  const [reason, setReason] = useState('');

  const generate = useMutation({
    mutationFn: () =>
      api.generateCancellationNotice(receiptId, {
        reasonCategory: category as CancellationReason,
        explanation: explanation.trim(),
        refundChequeEnclosed: refund,
        replacementReceiptEnclosed: replacementEnclosed,
        reason: reason.trim(),
      }),
    onSuccess: onDone,
  });

  const facts = draft.data?.facts;
  const signatory = draft.data?.signatory;
  const hasReplacement = Boolean(facts?.replacementReceiptNumber);
  // a reissued receipt's replacement is enclosed unless the CFO says otherwise
  const replacementEnclosed = hasReplacement && (replacement ?? true);
  const signatoryMissing = !signatory?.name || !signatory.phone;
  const complete = category !== '' && explanation.trim().length > 0 && reason.trim().length >= 3 && !signatoryMissing;
  const accepted = facts
    ? facts.acceptedFrom.slice(0, 10) === facts.acceptedThrough.slice(0, 10)
      ? facts.acceptedFrom.slice(0, 10)
      : `${facts.acceptedFrom.slice(0, 10)} to ${facts.acceptedThrough.slice(0, 10)}`
    : '';

  return (
    <Modal opened onClose={onClose} title={`Notice of Cancellation: ${receiptNumber}`} size="lg">
      {draft.isLoading ? (
        <Loader />
      ) : draft.isError || !facts || !signatory ? (
        <Alert color="red">{draft.error instanceof ApiError ? draft.error.message : 'Failed to load the notice.'}</Alert>
      ) : (
        <Stack gap="sm">
          <Text size="sm" c="dimmed">
            EO&apos;s sample form, filled from the receipt. The party CFO signs it for every entity. A new notice
            replaces the previous one as the receipt&apos;s notice; both are kept.
          </Text>
          <Text size="sm">
            <strong>{facts.contributorName}</strong>, {facts.contributorEmail ?? 'no email on file'},{' '}
            {facts.contributorAddress.join(', ')}
            <br />
            Issued by {facts.issuingEntity}: {money(facts.amountCents)} ({facts.form.toLowerCase()}), accepted{' '}
            {accepted}, receipt issued {facts.issueDate.slice(0, 10)}
          </Text>
          <Radio.Group
            label="Reason for cancellation"
            value={category}
            onChange={(v) => setCategory(v as CancellationReason)}
          >
            <Stack gap={4} mt={4}>
              {(Object.keys(CANCELLATION_REASON_LABELS) as CancellationReason[]).map((r) => (
                <Radio key={r} value={r} label={CANCELLATION_REASON_LABELS[r]} />
              ))}
            </Stack>
          </Radio.Group>
          <Textarea
            label="Explanation"
            description="Prints on the notice."
            autosize
            minRows={2}
            value={explanation}
            onChange={(e) => setExplanation(e.currentTarget.value)}
          />
          <Checkbox
            label="A refund cheque is enclosed"
            checked={refund}
            onChange={(e) => setRefund(e.currentTarget.checked)}
          />
          <Checkbox
            label={
              hasReplacement
                ? `Replacement receipt ${facts.replacementReceiptNumber} is enclosed`
                : 'A replacement receipt is enclosed (this receipt was not reissued)'
            }
            disabled={!hasReplacement}
            checked={replacementEnclosed}
            onChange={(e) => setReplacement(e.currentTarget.checked)}
          />
          {signatoryMissing ? (
            <Alert color="red">
              The party CFO&apos;s name and phone are not recorded. Add them under Admin &gt; Receipts, then
              generate the notice.
            </Alert>
          ) : (
            <Text size="sm">
              Signed by <strong>{signatory.name}</strong>, party CFO, {signatory.phone}
            </Text>
          )}
          <TextInput
            label="Reason (required)"
            description="At least 3 characters; recorded in the change log."
            value={reason}
            onChange={(e) => setReason(e.currentTarget.value)}
          />
          {generate.error && (
            <Alert color="red">
              {generate.error instanceof ApiError ? generate.error.message : 'Failed to generate the notice.'}
            </Alert>
          )}
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button onClick={() => generate.mutate()} loading={generate.isPending} disabled={!complete}>
              Generate notice
            </Button>
          </Group>
        </Stack>
      )}
    </Modal>
  );
}
