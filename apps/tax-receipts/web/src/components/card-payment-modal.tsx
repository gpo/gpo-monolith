import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  Button,
  Card,
  Group,
  Loader,
  Modal,
  NativeSelect,
  NumberInput,
  SegmentedControl,
  Stack,
  Table,
  Text,
  TextInput,
} from '@mantine/core';
import { CardElement, Elements, useElements, useStripe } from '@stripe/react-stripe-js';
import { loadStripe, type Stripe } from '@stripe/stripe-js';
import {
  api,
  ApiError,
  type CardFailure,
  type CardPaymentConfig,
  type CardPaymentView,
  type ChargeEntityOption,
  type ChargeOptions,
  type ContactDetail,
  type RoomFigures,
} from '../api.js';
import { ContactFormModal } from './contact-form-modal.js';

/**
 * Make payment (virtual terminal, #183): charge a donor's card through
 * Stripe from the contributor page.
 *
 *  1. Confirm the donor's details (Edit opens the contributor form), see
 *     their remaining room for every limit category, and pick the entity,
 *     the amount, and how often. The amount is capped at the room for that
 *     entity here, in the form only.
 *  2. "Continue to card" saves a pending payment; the card goes into
 *     Stripe's own field, straight to Stripe, never through the tool.
 *  3. The result: confirmed, or the full decline details with the fraud and
 *     retry warnings (which the server logs as it returns them).
 *
 * Closing the modal before charging leaves the payment pending; it is
 * cancelled in Stripe and voided automatically after an hour.
 */

const stripeCache = new Map<string, Promise<Stripe | null>>();
function stripeFor(publishableKey: string): Promise<Stripe | null> {
  let p = stripeCache.get(publishableKey);
  if (!p) {
    p = loadStripe(publishableKey);
    stripeCache.set(publishableKey, p);
  }
  return p;
}

export function dollars(cents: number): string {
  return `$${(cents / 100).toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function roomText(room: RoomFigures | null): string {
  if (!room || room.roomCents === null) return 'No limit set';
  return dollars(room.roomCents);
}

/** Stripe's test payment method ids, which the fake processor answers to. */
const TEST_CARDS = [
  { value: 'pm_card_visa', label: 'Visa that succeeds' },
  { value: 'pm_card_chargeDeclined', label: 'Card that is declined' },
  { value: 'pm_card_chargeDeclinedInsufficientFunds', label: 'Declined: insufficient funds' },
  { value: 'pm_card_chargeDeclinedFraudulent', label: 'Declined: suspected fraud' },
  { value: 'pm_card_authenticationRequired', label: 'Card that asks for 3D Secure' },
];

export const FRAUD_WARNING =
  'Stripe flagged this card as possible fraud. Do not tell the cardholder why it was declined: say only that the card was declined and suggest they contact their bank.';
export const RETRY_WARNING =
  'Do not keep retrying a declined card. Repeated attempts can get the account flagged by Stripe and the card networks. Ask for a different card, or another way to pay.';

type Draft = { optionKey: string; amount: number | ''; frequency: 'ONE_TIME' | 'MONTHLY' };

export function CardPaymentModal({ contact, onClose }: { contact: ContactDetail; onClose: () => void }) {
  const qc = useQueryClient();
  const config = useQuery({ queryKey: ['card-payment-config'], queryFn: api.cardPaymentConfig });
  // room is worked out when the modal opens, not rechecked before charging
  const options = useQuery({
    queryKey: ['card-payment-options', contact.id],
    queryFn: () => api.cardPaymentOptions(contact.id),
    staleTime: Infinity,
  });
  const [draft, setDraft] = useState<Draft>({ optionKey: '', amount: '', frequency: 'ONE_TIME' });
  const [attempt, setAttempt] = useState<{ cardPayment: CardPaymentView; option: ChargeEntityOption } | null>(null);
  const [result, setResult] = useState<{ cardPayment: CardPaymentView; failure: CardFailure | null } | null>(null);
  const [editing, setEditing] = useState(false);

  function close() {
    void qc.invalidateQueries({ queryKey: ['contact', contact.id] });
    // the next opening works the room out afresh
    qc.removeQueries({ queryKey: ['card-payment-options', contact.id] });
    onClose();
  }

  function tryAgain() {
    setAttempt(null);
    setResult(null);
    void qc.invalidateQueries({ queryKey: ['card-payment-options', contact.id] });
  }

  let body;
  if (config.isLoading || options.isLoading) body = <Loader />;
  else if (config.isError || options.isError || !config.data || !options.data) {
    body = <Alert color="red">{(options.error ?? config.error)?.message ?? 'Could not load card payment options.'}</Alert>;
  } else if (!config.data.enabled) {
    body = <Alert color="gray">Card payments are not set up here.</Alert>;
  } else if (result) {
    body = <ResultStep result={result} onTryAgain={tryAgain} onClose={close} onUpdate={setResult} />;
  } else if (attempt) {
    body = (
      <CardStep
        config={config.data}
        attempt={attempt}
        donorName={options.data.contact.name}
        onResult={setResult}
        onCancel={close}
      />
    );
  } else {
    body = (
      <DetailsStep
        data={options.data}
        draft={draft}
        setDraft={setDraft}
        onEdit={() => setEditing(true)}
        canEdit={contact.editable && !contact.mergedIntoId}
        onStarted={setAttempt}
        onFailedStart={setResult}
        onCancel={close}
      />
    );
  }

  return (
    <>
      <Modal opened={!editing} onClose={close} title={`Make payment: ${contact.name}`} size="lg">
        {config.data?.mode === 'fake' && (
          <Alert color="blue" mb="sm">
            Test mode: no card is charged and no Stripe account is used.
          </Alert>
        )}
        {config.data?.mode === 'test' && (
          <Alert color="blue" mb="sm">
            Stripe test mode: use Stripe's test card numbers. No real card is charged.
          </Alert>
        )}
        {body}
      </Modal>
      {editing && (
        <ContactFormModal
          contact={contact}
          onClose={() => {
            setEditing(false);
            void qc.invalidateQueries({ queryKey: ['card-payment-options', contact.id] });
          }}
        />
      )}
    </>
  );
}

function DetailsStep({
  data,
  draft,
  setDraft,
  onEdit,
  canEdit,
  onStarted,
  onFailedStart,
  onCancel,
}: {
  data: ChargeOptions;
  draft: Draft;
  setDraft: (d: Draft) => void;
  onEdit: () => void;
  canEdit: boolean;
  onStarted: (a: { cardPayment: CardPaymentView; option: ChargeEntityOption }) => void;
  onFailedStart: (r: { cardPayment: CardPaymentView; failure: CardFailure | null }) => void;
  onCancel: () => void;
}) {
  const { contact } = data;
  const option = data.options.find((o) => o.key === draft.optionKey) ?? null;
  const monthly = draft.frequency === 'MONTHLY';
  const capCents = option ? (monthly ? option.monthlyCapCents : option.room?.roomCents ?? null) : null;
  const amountCents = draft.amount === '' ? 0 : Math.round(draft.amount * 100);
  const overCap = capCents !== null && amountCents > capCents;
  const noRoom = capCents === 0;

  const start = useMutation({
    mutationFn: () =>
      api.startCardPayment({ contactId: contact.id, optionKey: draft.optionKey, amountCents, frequency: draft.frequency }),
    onSuccess: onStarted,
    onError: (err) => {
      // Stripe could not start it: the server has already voided the attempt
      if (err instanceof ApiError && err.status === 502) {
        onFailedStart({
          cardPayment: { status: 'FAILED' } as CardPaymentView,
          failure: { type: 'api_error', code: null, declineCode: null, message: err.message, fraud: false },
        });
      }
    },
  });

  const a = contact.formattedAddress;
  return (
    <Stack gap="sm">
      <Card withBorder>
        <Group justify="space-between" align="flex-start">
          <Stack gap={2}>
            <Text fw={600}>{contact.name}</Text>
            <Text size="sm">Email: {contact.email ?? '—'}</Text>
            <Text size="sm">Contributor ID: {contact.contributorId}</Text>
            <Text size="sm" c={a ? undefined : 'orange'}>
              Address: {a ? `${a.line1}, ${a.city} ${a.province} ${a.postalCode}` : 'none on file'}
            </Text>
          </Stack>
          {canEdit && (
            <Button size="xs" variant="subtle" onClick={onEdit}>
              Edit
            </Button>
          )}
        </Group>
        <Text size="xs" c="dimmed" mt="xs">
          Confirm these with the donor before taking the card.
        </Text>
      </Card>

      <Stack gap={4}>
        <Text fw={600} size="sm">
          Remaining contribution room for {data.year}
        </Text>
        <Table withTableBorder>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Limit</Table.Th>
              <Table.Th ta="right">Given</Table.Th>
              <Table.Th ta="right">Room left</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {data.summary.map((row) => (
              <Table.Tr key={row.label}>
                <Table.Td>{row.label}</Table.Td>
                <Table.Td ta="right">{row.room ? dollars(row.room.givenCents) : '—'}</Table.Td>
                <Table.Td ta="right">{roomText(row.room)}</Table.Td>
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
        <Text size="xs" c="dimmed">
          Includes payments still pending with Stripe.
        </Text>
      </Stack>

      <NativeSelect
        label="Give to"
        data={[
          { value: '', label: 'Choose an entity' },
          ...data.options.map((o) => ({ value: o.key, label: `${o.label} (room: ${roomText(o.room)})` })),
        ]}
        value={draft.optionKey}
        onChange={(e) => {
          const next = data.options.find((o) => o.key === e.currentTarget.value);
          setDraft({ ...draft, optionKey: e.currentTarget.value, frequency: next?.monthlyAllowed ? draft.frequency : 'ONE_TIME' });
        }}
        description={option ? `Reported for ${option.periodName}.` : 'Only entities registered with Elections Ontario for the current period are listed.'}
      />
      <SegmentedControl
        value={draft.frequency}
        onChange={(v) => setDraft({ ...draft, frequency: v as Draft['frequency'] })}
        data={[
          { value: 'ONE_TIME', label: 'One-time' },
          { value: 'MONTHLY', label: 'Monthly', disabled: true },
        ]}
      />
      <Text size="xs" c="dimmed" mt={-6}>
        Monthly card payments are not available yet.
      </Text>
      <NumberInput
        label="Amount ($)"
        min={0.01}
        decimalScale={2}
        fixedDecimalScale
        value={draft.amount}
        onChange={(v) => setDraft({ ...draft, amount: typeof v === 'number' ? v : '' })}
        description={
          capCents !== null
            ? `At most ${dollars(capCents)}${monthly ? ' a month (1/12 of the annual limit)' : ", the donor's remaining room"}`
            : option
              ? 'No contribution limit is set for this entity this year.'
              : undefined
        }
        error={
          noRoom
            ? 'The donor has no room left for this entity this year.'
            : overCap
              ? `More than the donor's remaining room of ${dollars(capCents!)}`
              : undefined
        }
      />
      {start.isError && !(start.error instanceof ApiError && start.error.status === 502) && (
        <Alert color="red">{start.error.message}</Alert>
      )}
      <Group justify="flex-end">
        <Button variant="default" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          disabled={!option || amountCents <= 0 || overCap || noRoom}
          loading={start.isPending}
          onClick={() => start.mutate()}
        >
          Continue to card
        </Button>
      </Group>
    </Stack>
  );
}

function CardStep({
  config,
  attempt,
  donorName,
  onResult,
  onCancel,
}: {
  config: CardPaymentConfig;
  attempt: { cardPayment: CardPaymentView; option: ChargeEntityOption };
  donorName: string;
  onResult: (r: { cardPayment: CardPaymentView; failure: CardFailure | null }) => void;
  onCancel: () => void;
}) {
  const [cardholderName, setCardholderName] = useState(donorName);
  const stripePromise = useMemo(
    () => (config.mode !== 'fake' && config.publishableKey ? stripeFor(config.publishableKey) : null),
    [config.mode, config.publishableKey],
  );
  const amount = attempt.cardPayment.amountCents ?? 0;
  const confirm = useMutation({
    mutationFn: (paymentMethodId: string) =>
      api.confirmCardPayment(attempt.cardPayment.id, { paymentMethodId, cardholderName: cardholderName.trim() }),
    onSuccess: onResult,
  });

  const header = (
    <>
      <Text>
        Charge <b>{dollars(amount)}</b> to the card, given to {attempt.option.label}.
      </Text>
      <TextInput
        label="Name on the card"
        value={cardholderName}
        onChange={(e) => setCardholderName(e.currentTarget.value)}
        description="As the cardholder gives it. A different name from the donor does not stop the payment."
      />
    </>
  );
  const error = confirm.isError ? <Alert color="red">{confirm.error.message}</Alert> : null;

  if (config.mode === 'fake' || !stripePromise) {
    return (
      <FakeCardForm header={header} error={error} amount={amount} pending={confirm.isPending} onCharge={(pm) => confirm.mutate(pm)} onCancel={onCancel} />
    );
  }
  return (
    <Elements stripe={stripePromise}>
      <StripeCardForm
        header={header}
        error={error}
        amount={amount}
        cardholderName={cardholderName}
        pending={confirm.isPending}
        onCharge={(pm) => confirm.mutate(pm)}
        onCancel={onCancel}
      />
    </Elements>
  );
}

function FakeCardForm(props: {
  header: ReactNode;
  error: ReactNode;
  amount: number;
  pending: boolean;
  onCharge: (paymentMethodId: string) => void;
  onCancel: () => void;
}) {
  const [card, setCard] = useState('pm_card_visa');
  return (
    <Stack gap="sm">
      {props.header}
      <NativeSelect label="Test card" data={TEST_CARDS} value={card} onChange={(e) => setCard(e.currentTarget.value)} />
      {props.error}
      <Group justify="flex-end">
        <Button variant="default" onClick={props.onCancel}>
          Cancel
        </Button>
        <Button loading={props.pending} onClick={() => props.onCharge(card)}>
          Charge {dollars(props.amount)}
        </Button>
      </Group>
    </Stack>
  );
}

function StripeCardForm(props: {
  header: ReactNode;
  error: ReactNode;
  amount: number;
  cardholderName: string;
  pending: boolean;
  onCharge: (paymentMethodId: string) => void;
  onCancel: () => void;
}) {
  const stripe = useStripe();
  const elements = useElements();
  const [complete, setComplete] = useState(false);
  const [cardError, setCardError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function charge() {
    const card = elements?.getElement(CardElement);
    if (!stripe || !card) return;
    setBusy(true);
    setCardError(null);
    // The card goes from Stripe's field straight to Stripe; the tool only
    // ever sees the payment method id.
    const { paymentMethod, error } = await stripe.createPaymentMethod({
      type: 'card',
      card,
      billing_details: { name: props.cardholderName.trim() || undefined },
    });
    setBusy(false);
    if (error || !paymentMethod) {
      setCardError(error?.message ?? 'The card could not be read.');
      return;
    }
    props.onCharge(paymentMethod.id);
  }

  return (
    <Stack gap="sm">
      {props.header}
      <Stack gap={4}>
        <Text size="sm" fw={500}>
          Card
        </Text>
        <Card withBorder p="sm">
          <CardElement
            options={{ hidePostalCode: false, style: { base: { fontSize: '16px' } } }}
            onChange={(e) => {
              setComplete(e.complete);
              setCardError(e.error?.message ?? null);
            }}
          />
        </Card>
        {cardError && (
          <Text size="xs" c="red">
            {cardError}
          </Text>
        )}
      </Stack>
      {props.error}
      <Group justify="flex-end">
        <Button variant="default" onClick={props.onCancel}>
          Cancel
        </Button>
        <Button disabled={!stripe || !complete} loading={busy || props.pending} onClick={() => void charge()}>
          Charge {dollars(props.amount)}
        </Button>
      </Group>
    </Stack>
  );
}

function ResultStep({
  result,
  onTryAgain,
  onClose,
  onUpdate,
}: {
  result: { cardPayment: CardPaymentView; failure: CardFailure | null };
  onTryAgain: () => void;
  onClose: () => void;
  onUpdate: (r: { cardPayment: CardPaymentView; failure: CardFailure | null }) => void;
}) {
  const { cardPayment, failure } = result;
  const pending = cardPayment.status === 'PENDING';

  // Stripe confirms through its webhook, usually within seconds.
  const poll = useQuery({
    queryKey: ['card-payment', cardPayment.id],
    queryFn: () => api.getCardPayment(cardPayment.id),
    enabled: pending && Boolean(cardPayment.id),
    refetchInterval: 2_000,
  });
  useEffect(() => {
    if (poll.data && poll.data.status !== 'PENDING') onUpdate({ cardPayment: poll.data, failure: null });
  }, [poll.data, onUpdate]);

  if (pending) {
    return (
      <Stack gap="sm">
        <Group gap="sm">
          <Loader size="sm" />
          <Text>Waiting for Stripe to confirm the payment…</Text>
        </Group>
        <Text size="sm" c="dimmed">
          You can close this window. The payment is confirmed automatically when Stripe reports it. Do not charge the card
          again.
        </Text>
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Close
          </Button>
        </Group>
      </Stack>
    );
  }

  if (cardPayment.status === 'SUCCEEDED') {
    return (
      <Stack gap="sm">
        <Alert color="green" title="Payment received">
          {cardPayment.amountCents !== null && <>{dollars(cardPayment.amountCents)} was charged. </>}
          The donor is sent a payment confirmation, which is not a tax receipt; their receipt goes out in a later issuance
          run.
        </Alert>
        {cardPayment.cardholderMismatch && (
          <Alert color="yellow">
            The name on the card ({cardPayment.cardholderName}) differs from the donor's. The payment went through; a
            work-queue item was opened to check it.
          </Alert>
        )}
        <Group justify="flex-end">
          <Button onClick={onClose}>Done</Button>
        </Group>
      </Stack>
    );
  }

  const declined = cardPayment.status === 'DECLINED';
  const fraud = failure?.fraud ?? cardPayment.fraud;
  return (
    <Stack gap="sm">
      <Alert color="red" title={declined ? 'Card declined' : 'Payment failed'}>
        <Text size="sm">{failure?.message ?? cardPayment.failureMessage}</Text>
        {(failure?.code ?? cardPayment.failureCode) && (
          <Text size="sm">Code: {failure?.code ?? cardPayment.failureCode}</Text>
        )}
        {(failure?.declineCode ?? cardPayment.declineCode) && (
          <Text size="sm">Decline reason: {failure?.declineCode ?? cardPayment.declineCode}</Text>
        )}
        <Text size="sm">Nothing was charged. This attempt is recorded as voided.</Text>
      </Alert>
      {fraud && (
        <Alert color="orange" title="Do not share these details">
          {FRAUD_WARNING}
        </Alert>
      )}
      {declined && (
        <Alert color="yellow" title="Do not retry over and over">
          {RETRY_WARNING}
        </Alert>
      )}
      <Group justify="flex-end">
        <Button variant="default" onClick={onClose}>
          Close
        </Button>
        <Button onClick={onTryAgain}>Start again</Button>
      </Group>
    </Stack>
  );
}
