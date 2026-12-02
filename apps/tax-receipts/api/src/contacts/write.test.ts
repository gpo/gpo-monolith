import { InMemoryQomon } from '@gpo/qomon-client/fake';
import { beforeEach, describe, expect, it } from 'vitest';
import { fixtureContact, fixtureWrite, makeContribution, resetDb, seedBaseline, testPrisma } from '../test/db.js';
import {
  ContactWriteError,
  createContact,
  PossibleDuplicateContactError,
  importQomonContact,
  updateContact,
  type ContactInput,
} from './write.js';
import { copyPendingContactsToQomon } from './qomon-copy.js';

const prisma = testPrisma();

const ADA: ContactInput = {
  firstName: ' Ada ',
  lastName: 'Lovelace',
  email: 'ada@example.org',
  address: { housenumber: '12', street: 'Queen St', city: 'Guelph', state: 'on', postalcode: 'n1h 1a1', country: 'ca' },
};

async function contactEntries(contactId: string) {
  return prisma.changeLogEntry.findMany({ where: { subjectType: 'Contact', subjectId: contactId }, orderBy: { at: 'asc' } });
}

describe('contact writes (#159: Cedar first)', () => {
  let actorUserId: string;

  beforeEach(async () => {
    await resetDb(prisma);
    actorUserId = (await seedBaseline(prisma)).adminUserId;
  });

  describe('with Qomon off', () => {
    it('adds a contributor with no Qomon link and logs the creation with the actor and reason', async () => {
      const contact = await createContact({ prisma }, { actorUserId, reason: 'walk-in cheque', contact: ADA });

      expect(contact).toMatchObject({
        qomonContactId: null,
        name: 'Ada Lovelace',
        firstName: 'Ada',
        lastName: 'Lovelace',
        email: 'ada@example.org',
        contributorType: 'INDIVIDUAL',
      });
      // every contact's EO contributor id is a tool-assigned number
      expect(contact.contributorId).toMatch(/^\d{8,10}$/);
      expect(contact.addresses).toEqual([
        { housenumber: '12', street: 'Queen St', city: 'Guelph', state: 'ON', postalcode: 'N1H 1A1', country: 'CA' },
      ]);
      const [entry] = await contactEntries(contact.id);
      expect(entry).toMatchObject({ actorUserId, reason: 'walk-in cheque', before: null });
      expect(entry!.after).toMatchObject({ name: 'Ada Lovelace', qomonContactId: null });
    });

    it('edits a contributor and logs before and after', async () => {
      const contact = await createContact({ prisma }, { actorUserId, reason: 'new donor', contact: ADA });
      const updated = await updateContact(
        { prisma },
        { actorUserId, reason: 'moved', contactId: contact.id, contact: { ...ADA, address: { ...ADA.address!, street: 'King St' } } },
      );

      expect(updated.addresses).toEqual([expect.objectContaining({ street: 'King St' })]);
      const entries = await contactEntries(contact.id);
      expect(entries).toHaveLength(2);
      expect(entries[1]).toMatchObject({ reason: 'moved', actorUserId });
      expect(entries[1]!.before).toMatchObject({ addresses: [expect.objectContaining({ street: 'Queen St' })] });
      expect(entries[1]!.after).toMatchObject({ addresses: [expect.objectContaining({ street: 'King St' })] });
    });

    it('refuses an edit that changes nothing, a blank name, and an incomplete address', async () => {
      const contact = await createContact({ prisma }, { actorUserId, reason: 'new donor', contact: ADA });
      await expect(
        updateContact({ prisma }, { actorUserId, reason: 'no-op', contactId: contact.id, contact: ADA }),
      ).rejects.toThrow('nothing to change');
      await expect(
        createContact({ prisma }, { actorUserId, reason: 'x', contact: { ...ADA, lastName: '  ' } }),
      ).rejects.toBeInstanceOf(ContactWriteError);
      await expect(
        createContact({ prisma }, { actorUserId, reason: 'x', contact: { ...ADA, address: { ...ADA.address!, city: '' } } }),
      ).rejects.toThrow('the address needs a city');
    });

    it('stops at a likely duplicate (same email, or same name and postal code) until confirmed', async () => {
      await createContact({ prisma }, { actorUserId, reason: 'first', contact: ADA });

      // a spouse sharing the email
      const spouse = { ...ADA, firstName: 'William', lastName: 'King' };
      await expect(createContact({ prisma }, { actorUserId, reason: 'x', contact: spouse })).rejects.toBeInstanceOf(
        PossibleDuplicateContactError,
      );
      // the same person typed again with no email
      const again = { ...ADA, firstName: 'ada', email: null, address: { ...ADA.address!, postalcode: 'N1H1A1' } };
      await expect(createContact({ prisma }, { actorUserId, reason: 'x', contact: again })).rejects.toThrow(
        'Ada Lovelace (ada@example.org)',
      );
      // same name elsewhere is a different person
      const namesake = { ...ADA, email: null, address: { ...ADA.address!, postalcode: 'K1A 0A6' } };
      await expect(createContact({ prisma }, { actorUserId, reason: 'x', contact: namesake })).resolves.toBeTruthy();

      const confirmed = await createContact({ prisma }, { actorUserId, reason: 'spouse', contact: spouse, allowDuplicate: true });
      expect(confirmed.name).toBe('William King');
    });

    it('edits a Qomon-linked contributor while Qomon is off, and queues its copy', async () => {
      const linked = await fixtureContact(prisma, { data: { name: 'Q Donor', firstName: 'Q', lastName: 'Donor', qomonContactId: 7n } });
      const updated = await updateContact({ prisma }, { actorUserId, reason: 'fix', contactId: linked.id, contact: { ...ADA } });
      expect(updated).toMatchObject({ name: 'Ada Lovelace', qomonContactId: 7n });
      expect(await prisma.contactQomonCopy.findUnique({ where: { contactId: linked.id } })).toMatchObject({ state: 'PENDING' });
    });

    it('queues a new contributor for Qomon, to copy once Qomon is enabled', async () => {
      const contact = await createContact({ prisma }, { actorUserId, reason: 'walk-in', contact: ADA });
      expect(await prisma.contactQomonCopy.findUnique({ where: { contactId: contact.id } })).toMatchObject({
        state: 'PENDING',
        attempts: 0,
      });
    });

    it('refuses to edit a merged-away contact', async () => {
      const survivor = await createContact({ prisma }, { actorUserId, reason: 'new', contact: ADA });
      const dup = await fixtureContact(prisma, {
        data: { name: 'Ada L', firstName: 'Ada', lastName: 'L', mergedIntoId: survivor.id, mergedAt: new Date() },
      });
      await expect(
        updateContact({ prisma }, { actorUserId, reason: 'fix', contactId: dup.id, contact: ADA }),
      ).rejects.toThrow('merged into another contact');
    });

    it("re-runs validation on the contributor's active contributions after an edit", async () => {
      const contact = await createContact({ prisma }, { actorUserId, reason: 'new donor', contact: ADA });
      const { contributionId } = await makeContribution(prisma, { contactId: contact.id, amountCents: 5_000 });
      // give it a period, or validation has nothing to run against
      await fixtureWrite(prisma, (tx) =>
        tx.contribution.update({ where: { id: contributionId }, data: { periodId: 67, entityKind: 'PARTY', receivedBy: 'GPO' } }),
      );

      await updateContact(
        { prisma },
        {
          actorUserId,
          reason: 'moved to BC',
          contactId: contact.id,
          contact: { ...ADA, address: { ...ADA.address!, city: 'Vancouver', state: 'BC', postalcode: 'V6B 1A1' } },
        },
      );
      const findings = await prisma.workItem.findMany({ where: { subjectId: contributionId, ruleRef: 'B1', status: 'OPEN' } });
      expect(findings).toHaveLength(1);
    });
  });

  describe('with Qomon enabled, Qomon gets a copy', () => {
    const copyOf = (contactId: string) => prisma.contactQomonCopy.findUniqueOrThrow({ where: { contactId } });

    it('saves the contributor in Cedar, then creates the Qomon copy and links it', async () => {
      const qomon = new InMemoryQomon();
      const contact = await createContact({ prisma, qomon }, { actorUserId, reason: 'new donor by phone', contact: ADA });

      expect(contact.qomonContactId).not.toBeNull();
      // the Qomon id is kept as a link; the EO contributor id is Cedar's own (#170)
      expect(contact.contributorId).toMatch(/^\d{8,10}$/);
      expect(contact.contributorId).not.toBe(String(contact.qomonContactId));
      const inQomon = await qomon.getContact(Number(contact.qomonContactId));
      expect(inQomon).toMatchObject({ firstname: 'Ada', surname: 'Lovelace', mail: 'ada@example.org' });
      expect(inQomon.address).toMatchObject({ street: 'Queen St', postalcode: 'N1H 1A1' });
      expect(await copyOf(contact.id)).toMatchObject({ state: 'SENT', attempts: 1, lastError: null });

      const entries = await contactEntries(contact.id);
      expect(entries[0]).toMatchObject({ actorUserId, reason: 'new donor by phone', before: null });
      expect(entries[1]).toMatchObject({ actorUserId, reason: expect.stringMatching(/^Qomon copy: created Qomon contact \d+$/) });
    });

    it('saves the contributor even when Qomon fails, and records the failure on the copy', async () => {
      const qomon = new InMemoryQomon();
      const down = {
        createContact: () => Promise.reject(new Error('Qomon is down')),
        getContact: (id: number) => qomon.getContact(id),
        updateContact: (id: number, changes: object) => qomon.updateContact(id, changes),
        findContacts: () => Promise.reject(new Error('Qomon is down')),
      };
      const contact = await createContact({ prisma, qomon: down }, { actorUserId, reason: 'x', contact: ADA });
      expect(contact).toMatchObject({ name: 'Ada Lovelace', qomonContactId: null });
      expect(await copyOf(contact.id)).toMatchObject({ state: 'FAILED', attempts: 1, lastError: 'Qomon is down' });

      // the next attempt, with Qomon back, gets through
      const result = await copyPendingContactsToQomon(prisma, qomon);
      expect(result).toMatchObject({ attempted: 1, sent: 1, failed: 0 });
      expect(await copyOf(contact.id)).toMatchObject({ state: 'SENT', attempts: 2, lastError: null });
    });

    it('links a contributor Qomon already holds instead of duplicating it', async () => {
      const qomon = new InMemoryQomon();
      const held = qomon.seedContact({ firstname: 'Ada', surname: 'Lovelace', mail: 'ada@example.org', phone: '519-555-0100' });
      const contact = await createContact({ prisma, qomon }, { actorUserId, reason: 'new', contact: ADA });

      expect(contact.qomonContactId).toBe(BigInt(held.id!));
      const inQomon = await qomon.getContact(held.id!);
      // Cedar's values, keeping what only Qomon holds
      expect(inQomon).toMatchObject({ firstname: 'Ada', phone: '519-555-0100' });
      expect(inQomon.address).toMatchObject({ postalcode: 'N1H 1A1' });
      expect((await qomon.findContacts({ surname: 'Lovelace' })).length).toBe(1);
      const entries = await contactEntries(contact.id);
      expect(entries[1]!.reason).toBe(`Qomon copy: linked to Qomon contact ${held.id}, which Qomon already held`);
    });

    it('matches on name and postal code when there is no email', async () => {
      const qomon = new InMemoryQomon();
      const held = qomon.seedContact({ firstname: 'Ada', surname: 'Lovelace', address: { postalcode: 'N1H 1A1' } });
      const contact = await createContact({ prisma, qomon }, { actorUserId, reason: 'new', contact: { ...ADA, email: null } });
      expect(contact.qomonContactId).toBe(BigInt(held.id!));
    });

    it('refuses to link a Qomon contact that is already the copy of another contributor', async () => {
      const qomon = new InMemoryQomon();
      const first = await createContact({ prisma, qomon }, { actorUserId, reason: 'new', contact: ADA });
      const second = await createContact(
        { prisma, qomon },
        { actorUserId, reason: 'same person, entered twice', contact: ADA, allowDuplicate: true },
      );
      expect(second.qomonContactId).toBeNull();
      expect(await copyOf(second.id)).toMatchObject({
        state: 'FAILED',
        lastError: expect.stringContaining(`already the copy of contributor ${first.contributorId}`),
      });
    });

    it('an edit saves in Cedar and overwrites the Qomon copy with Cedar values', async () => {
      const qomon = new InMemoryQomon();
      const contact = await createContact({ prisma, qomon }, { actorUserId, reason: 'new', contact: ADA });
      const qomonId = Number(contact.qomonContactId);
      // changed in Qomon since: neither reaches Cedar, and Cedar's email wins
      await qomon.updateContact(qomonId, { phone: '519-555-0100', mail: 'ada@new.example.org' });

      const updated = await updateContact(
        { prisma, qomon },
        { actorUserId, reason: 'married name', contactId: contact.id, contact: { ...ADA, lastName: 'King' } },
      );

      expect(updated).toMatchObject({ name: 'Ada King', lastName: 'King', email: 'ada@example.org' });
      const inQomon = await qomon.getContact(qomonId);
      expect(inQomon).toMatchObject({ surname: 'King', phone: '519-555-0100', mail: 'ada@example.org' });
      expect(await copyOf(contact.id)).toMatchObject({ state: 'SENT' });
      const entries = await contactEntries(contact.id);
      const edit = entries.find((e) => e.reason === 'married name')!;
      expect(edit.before).toMatchObject({ lastName: 'Lovelace' });
      expect(edit.after).toMatchObject({ lastName: 'King' });
    });

    it('saves the edit but fails the copy when the party space has no such Qomon contact', async () => {
      const qomon = new InMemoryQomon();
      const linked = await fixtureContact(prisma, {
        data: { name: 'Ada Lovelace', firstName: 'Ada', lastName: 'Lovelace', qomonContactId: 999_999n },
      });
      const updated = await updateContact(
        { prisma, qomon },
        { actorUserId, reason: 'typo', contactId: linked.id, contact: { ...ADA, firstName: 'Augusta' } },
      );
      // the link is kept (it may be a riding space's id); a person decides
      expect(updated).toMatchObject({ firstName: 'Augusta', qomonContactId: 999_999n });
      expect(await copyOf(linked.id)).toMatchObject({
        state: 'FAILED',
        lastError: expect.stringContaining('the party Qomon space has no contact 999999'),
      });
    });
  });

  describe('the import sweep never changes a Cedar contributor', () => {
    it('returns a linked contributor as it is, without asking Qomon', async () => {
      const linked = await fixtureContact(prisma, { data: { name: 'Q Donor', firstName: 'Q', lastName: 'Donor', qomonContactId: 7n } });
      let fetched = 0;
      const got = await importQomonContact(prisma, {
        reason: 'import',
        qomonContactId: 7,
        fetch: async () => {
          fetched += 1;
          return { id: 7, firstname: 'Changed', surname: 'In Qomon' };
        },
      });
      expect(got).toMatchObject({ id: linked.id, name: 'Q Donor' });
      expect(fetched).toBe(0);
    });

    it('links an unlinked contributor with the same email and surname, and queues Cedar values for Qomon', async () => {
      const local = await createContact({ prisma }, { actorUserId, reason: 'walk-in', contact: ADA });
      const got = await importQomonContact(prisma, {
        reason: 'import',
        qomonContactId: 42,
        fetch: async () => ({ id: 42, firstname: 'Adah', surname: 'lovelace', mail: 'ADA@example.org' }),
      });
      expect(got).toMatchObject({ id: local.id, firstName: 'Ada', qomonContactId: 42n });
      expect(await prisma.contactQomonCopy.findUnique({ where: { contactId: local.id } })).toMatchObject({ state: 'PENDING' });
    });

    it('creates a new contributor from Qomon when Cedar has none, already copied', async () => {
      const got = await importQomonContact(prisma, {
        reason: 'import',
        qomonContactId: 43,
        fetch: async () => ({ id: 43, firstname: 'Grace', surname: 'Hopper', mail: 'grace@example.org' }),
      });
      expect(got).toMatchObject({ name: 'Grace Hopper', qomonContactId: 43n });
      expect(await prisma.contactQomonCopy.findUnique({ where: { contactId: got.id } })).toMatchObject({ state: 'SENT' });
    });
  });

  it('the database refuses a contact write outside a change-logged transaction (invariant 5)', async () => {
    await expect(prisma.contact.create({ data: { name: 'Sneaky' } })).rejects.toThrow(/invariant 5/);
    const c = await fixtureContact(prisma, { data: { name: 'Dana' } });
    await expect(prisma.contact.update({ where: { id: c.id }, data: { name: 'Dana X' } })).rejects.toThrow(/invariant 5/);
  });

  it('the database assigns a unique contributor id at insert and never changes it', async () => {
    const tool = await fixtureContact(prisma, { data: { name: 'Tess' } });
    const other = await fixtureContact(prisma, { data: { name: 'Toby' } });
    const qomon = await fixtureContact(prisma, { data: { name: 'Quinn', qomonContactId: 12515n } });
    // one format for every contact, Qomon-linked or not (#170): a number
    // from 10,000,000 up, the range below being reserved for CiviCRM ids
    for (const c of [tool, other, qomon]) {
      expect(Number(c.contributorId)).toBeGreaterThanOrEqual(10_000_000);
      expect(c.contributorId).toMatch(/^\d{8,10}$/);
    }
    expect(new Set([tool, other, qomon].map((c) => c.contributorId)).size).toBe(3);
    expect(qomon.contributorId).not.toBe('12515');

    await expect(
      fixtureWrite(prisma, (tx) => tx.contact.update({ where: { id: tool.id }, data: { contributorId: '1' } })),
    ).rejects.toThrow(/never changed/);
  });

  it('a contact can keep an explicit contributor id (a CiviCRM import), which must be a plain number', async () => {
    const civi = await fixtureContact(prisma, { data: { name: 'Cora', contributorId: '48213' } });
    expect(civi.contributorId).toBe('48213');
    await expect(fixtureContact(prisma, { data: { name: 'Twin', contributorId: '48213' } })).rejects.toThrow();
    await expect(fixtureContact(prisma, { data: { name: 'Tee', contributorId: 'T48214' } })).rejects.toThrow(
      /contact_contributorId_numeric/,
    );
  });

  it('the database refuses to hard-delete a contact (invariant 4)', async () => {
    const c = await fixtureContact(prisma, { data: { name: 'Dana' } });
    await expect(prisma.contact.delete({ where: { id: c.id } })).rejects.toThrow(/invariant/);
  });
});
