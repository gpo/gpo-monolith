import { QomonNotFoundError, type QomonApi, type QomonContact } from '@gpo/qomon-client';
import { withChangeLog, type ChangeLogContext } from '../changelog/write.js';
import type { Contact, Prisma, PrismaClient, QomonCopyState } from '../generated/prisma/index.js';
import { addressFrom } from './address.js';

/**
 * Qomon's read-only copy of Cedar's contributors (#159; EO item 1.1).
 *
 * Cedar is the system of record. A contributor is saved here first, in its
 * own change-logged transaction, whether or not Qomon is reachable; then
 * this module copies the record to the party Qomon space. Nothing read from
 * Qomon changes a Cedar contributor: the only Qomon value Cedar keeps is the
 * link (`Contact.qomonContactId`), so the next copy updates the same Qomon
 * contact instead of making another.
 *
 * Each contributor's `ContactQomonCopy` row says whether Qomon has caught
 * up: PENDING after any change in Cedar, SENT once Qomon holds the current
 * values, FAILED when the last attempt did not get through. A copy is tried
 * straight after the save, and every PENDING or FAILED one is retried after
 * each party sweep (`sweeps/execute.ts`) and from Admin > Qomon. A contact
 * with no row and no link (one seeded or created before #159) counts as
 * PENDING.
 *
 * Matching: a contributor with no link is first looked up in Qomon (same
 * email and surname; or, with no email, same first name, surname, and
 * postal code). A match is linked and updated rather than duplicated; the
 * lowest Qomon id wins when Qomon itself holds duplicates. Only when nothing
 * matches is a new Qomon contact created.
 *
 * Only the fields Cedar holds are written: a blank email or address in
 * Cedar leaves Qomon's value alone rather than clearing it. A linked
 * contact the party space no longer has fails rather than being recreated,
 * since its id may come from a riding's own space.
 */

export type QomonCopyApi = Pick<QomonApi, 'createContact' | 'updateContact' | 'getContact' | 'findContacts'>;

export interface QomonCopyOutcome {
  state: QomonCopyState;
  /** the Qomon contact the copy went to, when it got through */
  qomonContactId: number | null;
  /** how the link was made, when this attempt made it */
  linked: 'matched' | 'created' | null;
  error: string | null;
}

/** Mark a contributor's copy as needing to go to Qomon. Called inside the
 *  same transaction as the Cedar write, so a saved change is never lost
 *  from the queue. */
export async function markQomonCopyPending(tx: Prisma.TransactionClient, contactId: string): Promise<void> {
  await tx.contactQomonCopy.upsert({
    where: { contactId },
    create: { contactId, state: 'PENDING' },
    update: { state: 'PENDING', lastError: null },
  });
}

/** A contributor that arrived from Qomon (the import sweep): Qomon already
 *  holds exactly these values. */
export async function markQomonCopySent(tx: Prisma.TransactionClient, contactId: string): Promise<void> {
  const now = new Date();
  await tx.contactQomonCopy.upsert({
    where: { contactId },
    create: { contactId, state: 'SENT', sentAt: now },
    update: { state: 'SENT', sentAt: now, lastError: null },
  });
}

/** Cedar's values as Qomon fields, leaving out what Cedar does not hold. */
export function qomonFieldsFromContact(contact: Contact): Partial<QomonContact> {
  const out: Partial<QomonContact> = {
    firstname: contact.firstName ?? undefined,
    surname: contact.lastName ?? undefined,
  };
  if (contact.email) out.mail = contact.email;
  const a = addressFrom(contact.addresses);
  if (a) {
    out.address = {
      housenumber: a.housenumber ?? null,
      street: a.street ?? null,
      city: a.city ?? null,
      state: a.state ?? null,
      postalcode: a.postalcode ?? null,
      country: a.country ?? null,
    };
  }
  return out;
}

/** The Qomon contact this contributor already is, if Qomon holds one. */
export async function findQomonMatch(qomon: Pick<QomonApi, 'findContacts'>, contact: Contact): Promise<number | null> {
  const surname = contact.lastName?.trim();
  if (!surname) return null;
  const email = contact.email?.trim();
  const postalcode = addressFrom(contact.addresses)?.postalcode?.trim();
  const firstname = contact.firstName?.trim();
  let found: QomonContact[];
  if (email) found = await qomon.findContacts({ mail: email, surname });
  else if (postalcode && firstname) found = await qomon.findContacts({ firstname, surname, postalcode });
  else return null;
  const ids = found.map((c) => c.id).filter((id): id is number => typeof id === 'number');
  return ids.length > 0 ? Math.min(...ids) : null;
}

export class QomonCopyConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QomonCopyConflictError';
  }
}

function describe(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 500);
}

async function linkToQomon(
  prisma: PrismaClient,
  contact: Contact,
  qomonContactId: number,
  how: 'matched' | 'created',
  actorUserId: string | null,
): Promise<void> {
  const reason =
    how === 'matched'
      ? `Qomon copy: linked to Qomon contact ${qomonContactId}, which Qomon already held`
      : `Qomon copy: created Qomon contact ${qomonContactId}`;
  await withChangeLog(prisma, { userId: actorUserId, reason }, async (ctx: ChangeLogContext) => {
    const after = await ctx.tx.contact.update({
      where: { id: contact.id },
      data: { qomonContactId: BigInt(qomonContactId) },
    });
    await ctx.log({
      subjectType: 'Contact',
      subjectId: contact.id,
      before: { qomonContactId: contact.qomonContactId === null ? null : String(contact.qomonContactId) },
      after: { qomonContactId: String(after.qomonContactId) },
    });
  });
}

/**
 * Copy one contributor to Qomon now. Never throws for a Qomon failure: the
 * outcome (and the `ContactQomonCopy` row) records it, and the Cedar record
 * is untouched either way, apart from the link.
 */
export async function copyContactToQomon(
  prisma: PrismaClient,
  qomon: QomonCopyApi,
  contactId: string,
  actorUserId: string | null,
): Promise<QomonCopyOutcome> {
  const contact = await prisma.contact.findUnique({ where: { id: contactId } });
  if (!contact) throw new Error(`no contact ${contactId}`);
  // a merged-away contributor has nothing to copy: the survivor carries it
  if (contact.mergedIntoId) {
    return { state: 'SENT', qomonContactId: null, linked: null, error: null };
  }

  const attemptAt = new Date();
  const fields = qomonFieldsFromContact(contact);
  let linked: QomonCopyOutcome['linked'] = null;
  let qomonId: number | null = contact.qomonContactId === null ? null : Number(contact.qomonContactId);

  try {
    if (qomonId !== null) {
      try {
        await qomon.updateContact(qomonId, fields);
      } catch (err) {
        // Not relinked automatically: the id may belong to a riding's own
        // space (the riding sweeps import contacts too), and relinking would
        // break that link. A person decides.
        if (err instanceof QomonNotFoundError) {
          throw new QomonCopyConflictError(
            `the party Qomon space has no contact ${qomonId} (deleted there, or it came from a riding's own space)`,
          );
        }
        throw err;
      }
    } else {
      const match = await findQomonMatch(qomon, contact);
      if (match !== null) {
        const other = await prisma.contact.findUnique({ where: { qomonContactId: BigInt(match) } });
        if (other && other.id !== contact.id) {
          throw new QomonCopyConflictError(
            `Qomon contact ${match} is already the copy of contributor ${other.contributorId} (${other.name}); if they are the same person, merge them`,
          );
        }
        await qomon.updateContact(match, fields);
        qomonId = match;
        linked = 'matched';
      } else {
        qomonId = (await qomon.createContact(fields)).id;
        linked = 'created';
      }
      await linkToQomon(prisma, contact, qomonId, linked, actorUserId);
    }
  } catch (err) {
    const error = describe(err);
    await prisma.contactQomonCopy.upsert({
      where: { contactId },
      create: { contactId, state: 'FAILED', attempts: 1, lastError: error, lastAttemptAt: attemptAt },
      update: { state: 'FAILED', attempts: { increment: 1 }, lastError: error, lastAttemptAt: attemptAt },
    });
    return { state: 'FAILED', qomonContactId: qomonId, linked, error };
  }

  // only SENT if nothing changed in Cedar while the copy was in flight
  const changedSince = await prisma.contact.count({ where: { id: contactId, updatedAt: { gt: contact.updatedAt } } });
  const state: QomonCopyState = changedSince > 0 && linked === null ? 'PENDING' : 'SENT';
  await prisma.contactQomonCopy.upsert({
    where: { contactId },
    create: { contactId, state, attempts: 1, lastAttemptAt: attemptAt, sentAt: attemptAt },
    update: { state, attempts: { increment: 1 }, lastError: null, lastAttemptAt: attemptAt, sentAt: attemptAt },
  });
  return { state, qomonContactId: qomonId, linked, error: null };
}

/** Contributors whose copy has not reached Qomon (oldest change first). */
export function pendingQomonCopyWhere(): Prisma.ContactWhereInput {
  return {
    mergedIntoId: null,
    OR: [
      { qomonCopy: { state: { in: ['PENDING', 'FAILED'] } } },
      { qomonCopy: { is: null }, qomonContactId: null },
    ],
  };
}

export interface QomonCopyRunResult {
  attempted: number;
  sent: number;
  failed: number;
  failures: Array<{ contactId: string; contributorId: string; name: string; error: string }>;
}

/** Copy every pending contributor to Qomon, up to `limit` per run. */
export async function copyPendingContactsToQomon(
  prisma: PrismaClient,
  qomon: QomonCopyApi,
  opts: { limit?: number; actorUserId?: string | null } = {},
): Promise<QomonCopyRunResult> {
  const pending = await prisma.contact.findMany({
    where: pendingQomonCopyWhere(),
    orderBy: { updatedAt: 'asc' },
    take: opts.limit ?? 500,
    select: { id: true, contributorId: true, name: true },
  });
  const result: QomonCopyRunResult = { attempted: 0, sent: 0, failed: 0, failures: [] };
  for (const c of pending) {
    result.attempted += 1;
    const outcome = await copyContactToQomon(prisma, qomon, c.id, opts.actorUserId ?? null);
    if (outcome.state === 'FAILED') {
      result.failed += 1;
      result.failures.push({ contactId: c.id, contributorId: c.contributorId, name: c.name, error: outcome.error ?? '' });
    } else {
      result.sent += 1;
    }
  }
  return result;
}

/** How many contributors Qomon has not caught up with, for Admin > Qomon. */
export async function qomonCopyBacklog(prisma: PrismaClient): Promise<{ pending: number; failed: number }> {
  const [pending, failed] = await Promise.all([
    prisma.contact.count({
      where: {
        mergedIntoId: null,
        OR: [{ qomonCopy: { state: 'PENDING' } }, { qomonCopy: { is: null }, qomonContactId: null }],
      },
    }),
    prisma.contact.count({ where: { mergedIntoId: null, qomonCopy: { state: 'FAILED' } } }),
  ]);
  return { pending, failed };
}
