import type { QomonContact } from '@gpo/qomon-client';
import { withChangeLog } from '../changelog/write.js';
import { runValidationForContribution } from '../validation/run.js';
import type { Contact, Prisma, PrismaClient } from '../generated/prisma/index.js';
import { addressFrom } from './address.js';
import { copyContactToQomon, markQomonCopyPending, markQomonCopySent, type QomonCopyApi } from './qomon-copy.js';

/**
 * The one write path for contributors (EO evaluation rows 19 to 22).
 * `contact` is a guarded table (invariant 5), so every insert and update,
 * whatever started it, runs inside `withChangeLog` and leaves a `Contact`
 * change-log entry with the actor, reason, before, and after.
 *
 * Cedar is the system of record for contributors (#159). Adding or editing
 * one saves it here first, whether or not Qomon is enabled or reachable, and
 * marks its Qomon copy PENDING in the same transaction. When Qomon is
 * enabled the copy is then sent straight away (`qomon-copy.ts`); a failure
 * there is recorded on the copy and retried later, and never undoes the
 * save. Nothing read from Qomon changes a Cedar contributor: the import
 * sweep only creates a contributor it has never seen, or links one Cedar
 * already holds (`importQomonContact`).
 */

export class ContactNotFoundError extends Error {
  readonly statusCode = 404;
  constructor(contactId: string) {
    super(`no contact ${contactId}`);
    this.name = 'ContactNotFoundError';
  }
}

export class ContactWriteError extends Error {
  readonly statusCode = 422;
  constructor(message: string) {
    super(message);
    this.name = 'ContactWriteError';
  }
}

/** Raised by {@link createContact} when the new contributor looks like one
 *  already on file (rule B4's matches: same email, or same name and postal
 *  code). Not a refusal: two people can share an email, so the caller can
 *  confirm and retry with `allowDuplicate`. */
export class PossibleDuplicateContactError extends Error {
  readonly statusCode = 409;
  constructor(readonly matches: Array<{ id: string; name: string; email: string | null }>) {
    super(
      `this may be a contributor already on file: ${matches
        .map((m) => (m.email ? `${m.name} (${m.email})` : m.name))
        .join(', ')}. Check the existing record, or confirm this is a different person`,
    );
    this.name = 'PossibleDuplicateContactError';
  }
}

/** A mailing address in Qomon's shape, which is also how `Contact.addresses`
 *  stores it (contacts/address.ts). */
export interface ContactAddressInput {
  housenumber: string | null;
  street: string;
  city: string;
  /** province or state, e.g. "ON" */
  state: string;
  postalcode: string;
  country: string;
}

export interface ContactInput {
  firstName: string;
  lastName: string;
  email: string | null;
  address: ContactAddressInput | null;
}

export interface ContactWriteDeps {
  prisma: PrismaClient;
  /** the party Qomon space, to copy the saved contributor to; absent while
   *  Qomon is off, when the copy waits as PENDING */
  qomon?: QomonCopyApi;
  /** test hook: leave the copy PENDING instead of sending it now */
  deferQomonCopy?: boolean;
}

/** The local columns for a contact as Qomon holds it. */
export function contactFieldsFromQomon(fetched: QomonContact, qomonContactId: number) {
  return {
    name: qomonDisplayName(fetched, qomonContactId),
    // Kept alongside `name` (ticket 4.1): the ALL/S2P2 EO reports need
    // Contributor_First_Name / Contributor_Last_Name as separate columns,
    // which the joined display name can't supply back apart.
    firstName: fetched.firstname?.trim() || null,
    lastName: fetched.surname?.trim() || null,
    email: fetched.mail ?? null,
    addresses: (fetched.address ? [fetched.address] : []) as Prisma.InputJsonValue,
  };
}

function qomonDisplayName(c: QomonContact, fallbackId: number): string {
  const parts = [c.firstname, c.surname].filter(
    (p): p is string => typeof p === 'string' && p.trim().length > 0,
  );
  return parts.length > 0 ? parts.join(' ') : `Qomon contact ${fallbackId}`;
}

function normalize(input: ContactInput): ContactInput {
  const firstName = input.firstName.trim();
  const lastName = input.lastName.trim();
  if (!firstName || !lastName) throw new ContactWriteError('a contributor needs a first and a last name');
  const email = input.email?.trim() || null;
  let address: ContactAddressInput | null = null;
  if (input.address) {
    const a = input.address;
    address = {
      housenumber: a.housenumber?.trim() || null,
      street: a.street.trim(),
      city: a.city.trim(),
      state: a.state.trim().toUpperCase(),
      postalcode: a.postalcode.trim().toUpperCase().replace(/\s+/g, ' '),
      country: a.country.trim().toUpperCase(),
    };
    const missing = [
      !address.street && 'a street',
      !address.city && 'a city',
      !address.state && 'a province',
      !address.postalcode && 'a postal code',
      !address.country && 'a country',
    ].filter((f): f is string => f !== false);
    if (missing.length > 0) throw new ContactWriteError(`the address needs ${missing.join(', ')}`);
  }
  return { firstName, lastName, email, address };
}

function localFields(input: ContactInput) {
  return {
    name: `${input.firstName} ${input.lastName}`,
    firstName: input.firstName,
    lastName: input.lastName,
    email: input.email,
    addresses: (input.address ? [{ ...input.address }] : []) satisfies Prisma.InputJsonValue,
  };
}

/** The current contact as a `ContactInput`, to diff an edit against. */
function asInput(contact: Contact): ContactInput {
  const a = addressFrom(contact.addresses);
  return {
    firstName: contact.firstName ?? '',
    lastName: contact.lastName ?? '',
    email: contact.email,
    address: a
      ? {
          housenumber: a.housenumber ?? null,
          street: a.street ?? '',
          city: a.city ?? '',
          state: a.state ?? '',
          postalcode: a.postalcode ?? '',
          country: a.country ?? '',
        }
      : null,
  };
}

function changedFields(before: ContactInput, after: ContactInput): Partial<ContactInput> {
  const changes: Partial<ContactInput> = {};
  if (before.firstName !== after.firstName) changes.firstName = after.firstName;
  if (before.lastName !== after.lastName) changes.lastName = after.lastName;
  if (before.email !== after.email) changes.email = after.email;
  if (JSON.stringify(before.address) !== JSON.stringify(after.address)) changes.address = after.address;
  return changes;
}

async function findLikelyDuplicates(prisma: PrismaClient, contact: ContactInput) {
  const or: Prisma.ContactWhereInput[] = [];
  if (contact.email) or.push({ email: { equals: contact.email, mode: 'insensitive' } });
  if (contact.address) {
    or.push({
      firstName: { equals: contact.firstName, mode: 'insensitive' },
      lastName: { equals: contact.lastName, mode: 'insensitive' },
    });
  }
  if (or.length === 0) return [];
  const candidates = await prisma.contact.findMany({
    where: { mergedIntoId: null, OR: or },
    select: { id: true, name: true, email: true, addresses: true },
    take: 10,
  });
  const postal = (v: string | null | undefined) => (v ?? '').replace(/\s+/g, '').toUpperCase();
  return candidates
    .filter(
      (c) =>
        (contact.email && c.email?.toLowerCase() === contact.email.toLowerCase()) ||
        (contact.address && postal(addressFrom(c.addresses)?.postalcode) === postal(contact.address.postalcode)),
    )
    .map(({ id, name, email }) => ({ id, name, email }));
}

/** Add a contributor (row 21 and 22). Checks for a likely duplicate first
 *  (rule B4 runs before anything is saved), unless the caller has
 *  confirmed this is a different person. */
export async function createContact(
  deps: ContactWriteDeps,
  input: { actorUserId: string; reason: string; contact: ContactInput; allowDuplicate?: boolean },
): Promise<Contact> {
  const contact = normalize(input.contact);
  const actor = { userId: input.actorUserId, reason: input.reason };

  if (!input.allowDuplicate) {
    const matches = await findLikelyDuplicates(deps.prisma, contact);
    if (matches.length > 0) throw new PossibleDuplicateContactError(matches);
  }

  // Cedar first: the contributor is saved whether or not Qomon answers
  const created = await withChangeLog(deps.prisma, actor, async (ctx) => {
    const row = await ctx.tx.contact.create({ data: localFields(contact) });
    await ctx.log({ subjectType: 'Contact', subjectId: row.id, after: row });
    await markQomonCopyPending(ctx.tx, row.id);
    return row;
  });
  return sendQomonCopy(deps, created, input.actorUserId);
}

/** Edit a contributor's name, email, or address. Re-runs validation on their
 *  active contributions, since the address drives rules such as B1. */
export async function updateContact(
  deps: ContactWriteDeps,
  input: { actorUserId: string; reason: string; contactId: string; contact: ContactInput },
): Promise<Contact> {
  const current = await deps.prisma.contact.findUnique({ where: { id: input.contactId } });
  if (!current) throw new ContactNotFoundError(input.contactId);
  if (current.mergedIntoId) {
    throw new ContactWriteError(`${current.name} was merged into another contact; edit the surviving contact`);
  }
  const next = normalize(input.contact);
  const changes = changedFields(asInput(current), next);
  if (Object.keys(changes).length === 0) throw new ContactWriteError('nothing to change');
  const actor = { userId: input.actorUserId, reason: input.reason };

  // Cedar first, whether or not the contributor has a Qomon copy
  const updated = await withChangeLog(deps.prisma, actor, async (ctx) => {
    const row = await ctx.tx.contact.update({ where: { id: current.id }, data: localFields(next) });
    await ctx.log({ subjectType: 'Contact', subjectId: row.id, before: current, after: row });
    await markQomonCopyPending(ctx.tx, row.id);
    return row;
  });

  await revalidateContact(deps.prisma, updated.id);
  return sendQomonCopy(deps, updated, input.actorUserId);
}

/** Send the saved contributor's copy to Qomon when Qomon is enabled. A
 *  failure is recorded on the copy, never thrown: the save stands. */
async function sendQomonCopy(deps: ContactWriteDeps, contact: Contact, actorUserId: string): Promise<Contact> {
  if (!deps.qomon || deps.deferQomonCopy) return contact;
  const outcome = await copyContactToQomon(deps.prisma, deps.qomon, contact.id, actorUserId);
  // a new link changed the row; return it as stored
  return outcome.linked ? deps.prisma.contact.findUniqueOrThrow({ where: { id: contact.id } }) : contact;
}

/**
 * A contributor the import sweep met on a Qomon transaction, as a Cedar
 * contact id. Qomon is an import source here, never an owner:
 *
 *  - already linked: that contributor, unchanged (whatever Qomon now holds);
 *  - not linked, but Cedar holds one unmerged contributor with no Qomon link
 *    and the same email and surname: linked to it, unchanged, and its copy
 *    marked PENDING so Qomon gets Cedar's values;
 *  - otherwise: a new Cedar contributor created from what Qomon holds, whose
 *    copy is already SENT.
 *
 * Change-logged with no actor (`system`), like the payment it arrives with.
 */
export async function importQomonContact(
  prisma: PrismaClient,
  input: { reason: string; qomonContactId: number; fetch: () => Promise<QomonContact> },
): Promise<Contact> {
  const qomonContactId = BigInt(input.qomonContactId);
  const existing = await prisma.contact.findUnique({ where: { qomonContactId } });
  if (existing) return existing;

  const fetched = await input.fetch();
  const fields = contactFieldsFromQomon(fetched, input.qomonContactId);
  const mail = fetched.mail?.trim();
  const surname = fetched.surname?.trim();
  const match =
    mail && surname
      ? await prisma.contact.findFirst({
          where: {
            qomonContactId: null,
            mergedIntoId: null,
            email: { equals: mail, mode: 'insensitive' },
            lastName: { equals: surname, mode: 'insensitive' },
          },
          orderBy: { createdAt: 'asc' },
        })
      : null;

  if (match) {
    return withChangeLog(
      prisma,
      { userId: null, reason: `import sweep: Qomon contact ${input.qomonContactId} matched an existing contributor` },
      async (ctx) => {
        const after = await ctx.tx.contact.update({ where: { id: match.id }, data: { qomonContactId } });
        await ctx.log({
          subjectType: 'Contact',
          subjectId: match.id,
          before: { qomonContactId: null },
          after: { qomonContactId: String(qomonContactId) },
        });
        await markQomonCopyPending(ctx.tx, match.id);
        return after;
      },
    );
  }

  return withChangeLog(prisma, { userId: null, reason: input.reason }, async (ctx) => {
    const created = await ctx.tx.contact.create({ data: { qomonContactId, ...fields, lastSyncedAt: new Date() } });
    await ctx.log({ subjectType: 'Contact', subjectId: created.id, after: created });
    await markQomonCopySent(ctx.tx, created.id);
    return created;
  });
}

/** Re-run the rule registry over a contact's active contributions. */
export async function revalidateContact(prisma: PrismaClient, contactId: string): Promise<void> {
  const contributions = await prisma.contribution.findMany({
    where: { contactId, status: 'ACTIVE' },
    select: { id: true },
  });
  for (const c of contributions) await runValidationForContribution(prisma, c.id);
}
