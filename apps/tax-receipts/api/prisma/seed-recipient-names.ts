import type { PrismaClient } from '../src/generated/prisma/index.js';
import { setAssociationName, setCampaignName } from '../src/receipts/recipient.js';
import { getReceiptSettings, setPartyCfoSignatory } from '../src/receipts/settings.js';

/**
 * Every riding's association, and every riding's campaign in every election
 * period, gets a legal name in GPO's filing format, so fixture receipts can
 * issue for any entity (#185). Fixture names only: the real ones are entered
 * by the party CFO under Admin > Recipient names. Existing names are kept.
 */
export async function ensureRecipientNames(prisma: PrismaClient, cfoUserId: string): Promise<void> {
  const reason = 'fixture: legal name in GPO\'s EO filing format';
  const ridings = await prisma.riding.findMany({ orderBy: { ridingNumber: 'asc' } });
  const elections = await prisma.period.findMany({ where: { kind: { not: 'ANNUAL' } } });
  const pad = (n: number) => String(n).padStart(3, '0');
  let added = 0;
  for (const r of ridings) {
    if (!(await prisma.associationName.findUnique({ where: { ridingNumber: r.ridingNumber } }))) {
      const plain = r.name.replace(/[\u2013\u2014-]/g, ' ').replace(/\s+/g, ' ').trim();
      await setAssociationName(prisma, { ridingNumber: r.ridingNumber, name: `${pad(r.ridingNumber)} ${plain}`, actorUserId: cfoUserId, reason });
      added += 1;
    }
    for (const e of elections) {
      const key = { periodId: e.id, ridingNumber: r.ridingNumber };
      if (await prisma.campaignName.findUnique({ where: { periodId_ridingNumber: key } })) continue;
      const year = e.startsAt.getUTCFullYear();
      await setCampaignName(prisma, {
        ...key,
        name: `${pad(r.ridingNumber)} - Campaign to Elect Fixture Candidate ${pad(r.ridingNumber)} - ${year}`,
        actorUserId: cfoUserId,
        reason,
      });
      added += 1;
    }
  }
  console.log(`  recorded ${added} association and campaign names`);
}

/** A placeholder party CFO signs fixture Notices of Cancellation (#187), so
 *  the notice can be generated on a fresh database. The real name and phone
 *  are entered under Admin > Receipts. An existing signatory is kept. */
export async function ensureNoticeSignatory(prisma: PrismaClient, cfoUserId: string): Promise<void> {
  const settings = await getReceiptSettings(prisma);
  if (settings.partyCfoName && settings.partyCfoPhone) return;
  await setPartyCfoSignatory(
    prisma,
    { userId: cfoUserId, reason: 'fixture: Notice of Cancellation signatory' },
    { partyCfoName: 'Fixture Party CFO', partyCfoPhone: '416-555-0100' },
  );
  console.log('Notice of Cancellation signatory (#187): Fixture Party CFO, 416-555-0100');
}
