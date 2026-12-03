import { remainingEligibleCents } from '@gpo/tax-receipts-core';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { addressFrom, formatAddress } from '../contacts/address.js';
import {
  copyContactToQomon,
  copyPendingContactsToQomon,
  qomonCopyBacklog,
} from '../contacts/qomon-copy.js';
import {
  createContact,
  PossibleDuplicateContactError,
  updateContact,
  type ContactWriteDeps,
} from '../contacts/write.js';
import type { Contact, ContactQomonCopy } from '../generated/prisma/index.js';
import type { SessionUser } from '../plugins/auth.js';
import type { QomonSource } from '../qomon/settings.js';

/**
 * Contributors (EO evaluation rows 20 to 23): search, view, add, and edit.
 * Reads need `read Contribution` (every signed-in user); adding needs
 * `create Contact` and editing `update Contact` (`contact.manage`).
 *
 * Cedar is the system of record (#159): adding or editing saves here first,
 * and when Qomon is enabled in Admin > Qomon (read per request) a read-only
 * copy is then sent to it. A Qomon failure never fails the save; the
 * response's `qomonCopy` says where the copy stands, and
 * `GET /contacts/settings` tells the form whether a copy will be sent.
 */

const AddressBody = z.object({
  housenumber: z.string().trim().max(20).nullish().transform((v) => v || null),
  street: z.string().trim().min(1, 'a street is required').max(200),
  city: z.string().trim().min(1, 'a city is required').max(100),
  state: z.string().trim().min(1, 'a province is required').max(50),
  postalcode: z.string().trim().min(1, 'a postal code is required').max(20),
  country: z.string().trim().min(1).max(50).default('CA'),
});

const ContactFields = z.object({
  reason: z.string().trim().min(3),
  firstName: z.string().trim().min(1, 'a first name is required').max(100),
  lastName: z.string().trim().min(1, 'a last name is required').max(100),
  email: z
    .string()
    .trim()
    .max(254)
    .nullish()
    .transform((v) => v || null)
    .pipe(z.string().email().nullable()),
  address: AddressBody.nullish().transform((v) => v ?? null),
});

const NewContactBody = ContactFields.extend({
  /** confirms a likely duplicate is a different person (rule B4) */
  allowDuplicate: z.boolean().optional(),
});

function serializeQomonCopy(c: Contact & { qomonCopy?: ContactQomonCopy | null }) {
  const copy = c.qomonCopy ?? null;
  // no row yet: a contact from before #159 that has never been copied
  if (!copy) return c.qomonContactId === null ? { state: 'PENDING' as const, lastError: null, sentAt: null } : null;
  return { state: copy.state, lastError: copy.lastError, sentAt: copy.sentAt?.toISOString() ?? null };
}

function serializeContact(c: Contact & { qomonCopy?: ContactQomonCopy | null }) {
  const address = addressFrom(c.addresses);
  return {
    id: c.id,
    name: c.name,
    firstName: c.firstName,
    lastName: c.lastName,
    email: c.email,
    contributorType: c.contributorType,
    contributorId: c.contributorId,
    /** the raw address, for the edit form */
    address: address
      ? {
          housenumber: address.housenumber ?? null,
          street: address.street ?? '',
          city: address.city ?? '',
          state: address.state ?? '',
          postalcode: address.postalcode ?? '',
          country: address.country ?? '',
        }
      : null,
    formattedAddress: formatAddress(c.addresses),
    /** the Qomon contact holding this contributor's read-only copy */
    qomonContactId: c.qomonContactId === null ? null : String(c.qomonContactId),
    /** whether Qomon has caught up with Cedar's record */
    qomonCopy: serializeQomonCopy(c),
    mergedIntoId: c.mergedIntoId,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
  };
}

export async function contactRoutes(app: FastifyInstance, opts: { qomon: QomonSource }): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  const depsNow = async (): Promise<ContactWriteDeps> => ({ prisma: app.prisma, qomon: await opts.qomon() });

  const withCopy = (id: string) =>
    app.prisma.contact.findUniqueOrThrow({ where: { id }, include: { qomonCopy: true } });

  r.get('/contacts/settings', async (request, reply) => {
    if (!request.user) return reply.code(401).send({ error: 'authentication required' });
    return reply.send({ qomonEnabled: (await opts.qomon()) !== undefined });
  });

  // Qomon's copy of every contributor: how far behind it is, and a way to
  // send what is waiting now rather than after the next sweep.
  r.get('/contacts/qomon-copy', async (request, reply) => {
    if (!request.user) return reply.code(401).send({ error: 'authentication required' });
    if (!request.ability.can('update', 'Contact')) {
      return reply.code(403).send({ error: 'not permitted to manage contributors' });
    }
    return reply.send({ qomonEnabled: (await opts.qomon()) !== undefined, ...(await qomonCopyBacklog(app.prisma)) });
  });

  r.post('/contacts/qomon-copy/send', async (request, reply) => {
    const user = request.user as SessionUser | undefined;
    if (!user) return reply.code(401).send({ error: 'authentication required' });
    if (!request.ability.can('update', 'Contact')) {
      return reply.code(403).send({ error: 'not permitted to manage contributors' });
    }
    const qomon = await opts.qomon();
    if (!qomon) return reply.code(409).send({ error: 'Qomon is not enabled (Admin > Qomon)' });
    return reply.send(await copyPendingContactsToQomon(app.prisma, qomon, { actorUserId: user.id }));
  });

  r.route({
    method: 'POST',
    url: '/contacts/:id/qomon-copy',
    schema: { params: z.object({ id: z.string() }) },
    handler: async (request, reply) => {
      const user = request.user as SessionUser | undefined;
      if (!user) return reply.code(401).send({ error: 'authentication required' });
      if (!request.ability.can('update', 'Contact')) {
        return reply.code(403).send({ error: 'not permitted to manage contributors' });
      }
      const qomon = await opts.qomon();
      if (!qomon) return reply.code(409).send({ error: 'Qomon is not enabled (Admin > Qomon)' });
      const exists = await app.prisma.contact.findUnique({ where: { id: request.params.id }, select: { id: true } });
      if (!exists) return reply.code(404).send({ error: `no contact ${request.params.id}` });
      await copyContactToQomon(app.prisma, qomon, request.params.id, user.id);
      return reply.send(serializeContact(await withCopy(request.params.id)));
    },
  });

  // The donor picker (payment entry, move, split, and merge) and the
  // Contributors list. Merged-away contacts are left out unless asked for:
  // nothing can be attributed to them any more.
  r.route({
    method: 'GET',
    url: '/contacts',
    schema: {
      querystring: z.object({
        // optional for the Contributors list; too short to be useful below two
        query: z.string().trim().min(2).optional(),
        includeMerged: z.enum(['true', 'false']).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(20),
      }),
    },
    handler: async (request, reply) => {
      const user = request.user as SessionUser | undefined;
      if (!user) return reply.code(401).send({ error: 'authentication required' });
      if (!request.ability.can('read', 'Contribution')) {
        return reply.code(403).send({ error: 'not permitted to read contributions' });
      }
      const { query, includeMerged, limit } = request.query;
      const rows = await app.prisma.contact.findMany({
        where: {
          ...(includeMerged === 'true' ? {} : { mergedIntoId: null }),
          ...(query
            ? {
                OR: [
                  { name: { contains: query, mode: 'insensitive' } },
                  { email: { contains: query, mode: 'insensitive' } },
                ],
              }
            : {}),
        },
        orderBy: { name: 'asc' },
        take: limit,
        select: { id: true, name: true, email: true, qomonContactId: true, mergedIntoId: true, addresses: true },
      });
      return reply.send({
        data: rows.map((c) => ({
          id: c.id,
          name: c.name,
          email: c.email,
          qomonContactId: c.qomonContactId === null ? null : String(c.qomonContactId),
          mergedIntoId: c.mergedIntoId,
          formattedAddress: formatAddress(c.addresses),
        })),
      });
    },
  });

  r.route({
    method: 'GET',
    url: '/contacts/:id',
    schema: { params: z.object({ id: z.string() }) },
    handler: async (request, reply) => {
      const user = request.user as SessionUser | undefined;
      if (!user) return reply.code(401).send({ error: 'authentication required' });
      if (!request.ability.can('read', 'Contribution')) {
        return reply.code(403).send({ error: 'not permitted to read contributions' });
      }
      const contact = await app.prisma.contact.findUnique({
        where: { id: request.params.id },
        include: { qomonCopy: true },
      });
      if (!contact) return reply.code(404).send({ error: `no contact ${request.params.id}` });

      const [contributions, changeLog] = await Promise.all([
        app.prisma.contribution.findMany({
          where: {
            contactId: contact.id,
            // a riding-scoped user sees party-level rows and their ridings
            ...(user.allRidings
              ? {}
              : { OR: [{ ridingNumber: null }, { ridingNumber: { in: user.ridingGrants } }] }),
          },
          orderBy: { acceptedAt: 'desc' },
          take: 200,
          select: {
            id: true,
            amountCents: true,
            nonDeductibleCents: true,
            acceptedAt: true,
            status: true,
            periodId: true,
            entityKind: true,
            ridingNumber: true,
            goodsServices: true,
            receivedBy: true,
            leadershipContestantId: true,
            allocations: {
              select: {
                receiptId: true,
                contributionId: true,
                amountCents: true,
                receipt: { select: { status: true, receiptNumber: true, issueDate: true } },
              },
              orderBy: { receipt: { issueDate: 'asc' } },
            },
          },
        }),
        app.prisma.changeLogEntry.findMany({
          where: { subjectType: 'Contact', subjectId: contact.id },
          orderBy: { at: 'desc' },
          include: { actor: { select: { name: true } } },
        }),
      ]);

      return reply.send({
        ...serializeContact(contact),
        editable: contact.mergedIntoId === null,
        contributions: contributions.map(({ allocations, nonDeductibleCents, ...c }) => ({
          ...c,
          acceptedAt: c.acceptedAt.toISOString(),
          // what a new receipt could still cover (invariant 1): drives the
          // "issue one receipt for these" selection (EO evaluation rows 43, 46)
          remainingCents: remainingEligibleCents(
            { id: c.id, amountCents: c.amountCents, nonDeductibleCents },
            allocations.map((a) => ({ ...a, receiptStatus: a.receipt.status })),
          ),
          // every receipt that has covered it, with its status (a lost one reads LOST)
          receipts: allocations.map((a) => ({
            id: a.receiptId,
            receiptNumber: a.receipt.receiptNumber,
            status: a.receipt.status,
          })),
        })),
        changeLog: changeLog.map((e) => ({
          id: e.id,
          actorUserId: e.actorUserId,
          actorName: e.actor?.name ?? null,
          reason: e.reason,
          before: e.before,
          after: e.after,
          at: e.at.toISOString(),
          correlationId: e.correlationId,
        })),
      });
    },
  });

  r.route({
    method: 'POST',
    url: '/contacts',
    schema: { body: NewContactBody },
    handler: async (request, reply) => {
      const user = request.user as SessionUser | undefined;
      if (!user) return reply.code(401).send({ error: 'authentication required' });
      if (!request.ability.can('create', 'Contact')) {
        return reply.code(403).send({ error: 'not permitted to add contributors' });
      }
      const { reason, allowDuplicate, ...contact } = request.body;
      try {
        const created = await createContact(await depsNow(), { actorUserId: user.id, reason, contact, allowDuplicate });
        return reply.code(201).send(serializeContact(await withCopy(created.id)));
      } catch (err) {
        if (err instanceof PossibleDuplicateContactError) {
          return reply.code(409).send({ error: err.message, duplicates: err.matches });
        }
        throw err;
      }
    },
  });

  r.route({
    method: 'PATCH',
    url: '/contacts/:id',
    schema: { params: z.object({ id: z.string() }), body: ContactFields },
    handler: async (request, reply) => {
      const user = request.user as SessionUser | undefined;
      if (!user) return reply.code(401).send({ error: 'authentication required' });
      if (!request.ability.can('update', 'Contact')) {
        return reply.code(403).send({ error: 'not permitted to edit contributors' });
      }
      const { reason, ...contact } = request.body;
      const updated = await updateContact(await depsNow(), {
        actorUserId: user.id,
        reason,
        contactId: request.params.id,
        contact,
      });
      return reply.send(serializeContact(await withCopy(updated.id)));
    },
  });
}
