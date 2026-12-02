import type { EntityKind } from '@gpo/tax-receipts-core';
import { withChangeLog } from '../changelog/write.js';
import type { AssociationName, CampaignName, Prisma, PrismaClient } from '../generated/prisma/index.js';

/**
 * The recipient a receipt names (#185; EFA s. 17(7)(b), evaluation rows 42
 * and 49; Party CFO Handbook p. 52 and 63 to 66): the party, its
 * constituency association in the contribution's riding, its candidate's
 * campaign in that riding for the contribution's election period, or the
 * leadership contestant. It always comes from the contribution: nobody
 * types it while issuing, reissuing, reprinting, or correcting a receipt
 * (EO item 2). The name a receipt printed is kept on `Receipt.recipientName`
 * and never changes (invariant 7).
 *
 * The legal names of associations and campaigns are a registry the party
 * CFO maintains (`association_name`, `campaign_name`), in the format GPO
 * already files with EO. A receipt cannot be issued for an entity whose name
 * is missing: `resolveRecipientNames` names every missing one before any
 * write.
 */

/** The party's legal name. The receipt template's letterhead carries it on
 *  every receipt as well (Party CFO Handbook p. 66). */
export const PARTY_LEGAL_NAME = 'Green Party of Ontario';

/** The party's mailing address and phone, as the receipt letterhead prints
 *  them. The Notice of Cancellation prints them too (#187). */
export const PARTY_MAILING_ADDRESS = ['PO Box 1132 Station F', 'Toronto, ON M4Y 2T8'] as const;
export const PARTY_PHONE = '(416) 977-7476';

type Db = PrismaClient | Prisma.TransactionClient;

/** What decides a receipt's recipient: the fields of its contribution. A
 *  combined receipt's contributions agree on all of them (`combined.ts`). */
export interface RecipientSubject {
  entityKind: EntityKind;
  ridingNumber: number | null;
  periodId: number | null;
  leadershipContestantId: string | null;
}

export class MissingRecipientNameError extends Error {
  readonly statusCode = 422;
  constructor(readonly missing: string[]) {
    super(
      `Cedar has no legal name for ${missing.join('; ')}. The party CFO records it under Admin > Recipient names, ` +
        'then the receipt can be issued.',
    );
    this.name = 'MissingRecipientNameError';
  }
}

export function recipientKey(s: RecipientSubject): string {
  switch (s.entityKind) {
    case 'PARTY':
      return 'PARTY';
    case 'CA':
      return `CA:${s.ridingNumber ?? ''}`;
    case 'CAMPAIGN':
      return `CAMPAIGN:${s.periodId ?? ''}:${s.ridingNumber ?? ''}`;
    case 'LEADERSHIP':
      return `LEADERSHIP:${s.leadershipContestantId ?? ''}`;
  }
}

function pad3(n: number): string {
  return String(n).padStart(3, '0');
}

/**
 * Every subject's recipient name, keyed by `recipientKey`. Throws
 * `MissingRecipientNameError` listing every entity whose name Cedar doesn't
 * have, so the CFO sees them all at once and nothing has been written.
 */
export async function resolveRecipientNames(
  db: Db,
  subjects: readonly RecipientSubject[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const missing: string[] = [];

  const caRidings = new Set<number>();
  const campaignKeys: { periodId: number; ridingNumber: number }[] = [];
  const contestantIds = new Set<string>();
  for (const s of subjects) {
    if (s.entityKind === 'CA' && s.ridingNumber !== null) caRidings.add(s.ridingNumber);
    if (s.entityKind === 'CAMPAIGN' && s.ridingNumber !== null && s.periodId !== null) {
      campaignKeys.push({ periodId: s.periodId, ridingNumber: s.ridingNumber });
    }
    if (s.entityKind === 'LEADERSHIP' && s.leadershipContestantId !== null) contestantIds.add(s.leadershipContestantId);
  }

  const [associations, campaigns, contestants, ridings, periods] = await Promise.all([
    caRidings.size > 0
      ? db.associationName.findMany({ where: { ridingNumber: { in: [...caRidings] } } })
      : Promise.resolve([] as AssociationName[]),
    campaignKeys.length > 0
      ? db.campaignName.findMany({ where: { OR: campaignKeys } })
      : Promise.resolve([] as CampaignName[]),
    contestantIds.size > 0
      ? db.leadershipContestant.findMany({ where: { id: { in: [...contestantIds] } }, select: { id: true, name: true } })
      : Promise.resolve([]),
    db.riding.findMany({ select: { ridingNumber: true, name: true } }),
    db.period.findMany({ select: { id: true, name: true } }),
  ]);
  const ridingName = (n: number) => ridings.find((r) => r.ridingNumber === n)?.name;
  const describeRiding = (n: number | null) =>
    n === null ? 'no riding' : `riding ${pad3(n)}${ridingName(n) ? ` ${ridingName(n)}` : ''}`;

  for (const s of subjects) {
    const key = recipientKey(s);
    if (out.has(key)) continue;
    let name: string | undefined;
    let what: string;
    switch (s.entityKind) {
      case 'PARTY':
        name = PARTY_LEGAL_NAME;
        what = 'the party';
        break;
      case 'CA':
        name = associations.find((a) => a.ridingNumber === s.ridingNumber)?.name;
        what = `the constituency association in ${describeRiding(s.ridingNumber)}`;
        break;
      case 'CAMPAIGN': {
        name = campaigns.find((c) => c.ridingNumber === s.ridingNumber && c.periodId === s.periodId)?.name;
        const period = periods.find((p) => p.id === s.periodId)?.name;
        what = `the campaign in ${describeRiding(s.ridingNumber)} for ${period ?? `period ${s.periodId ?? 'unknown'}`}`;
        break;
      }
      case 'LEADERSHIP':
        name = contestants.find((c) => c.id === s.leadershipContestantId)?.name;
        what = 'the leadership contestant (none is named on the contribution)';
        break;
    }
    if (name && name.trim()) out.set(key, name.trim());
    else if (!missing.includes(what)) missing.push(what);
  }

  if (missing.length > 0) throw new MissingRecipientNameError(missing);
  return out;
}

/** One subject's recipient name; see `resolveRecipientNames`. */
export async function resolveRecipientName(db: Db, subject: RecipientSubject): Promise<string> {
  return (await resolveRecipientNames(db, [subject])).get(recipientKey(subject))!;
}

// ---- The registry -----------------------------------------------------------

export class RecipientNameError extends Error {
  readonly statusCode = 422;
  constructor(message: string) {
    super(message);
    this.name = 'RecipientNameError';
  }
}

export interface RecipientNamesView {
  associations: { ridingNumber: number; ridingName: string | null; name: string | null; updatedAt: string | null }[];
  campaigns: {
    periodId: number;
    periodName: string;
    ridingNumber: number;
    ridingName: string | null;
    name: string;
    updatedAt: string;
  }[];
}

/** Every riding with its association's legal name (null when not recorded
 *  yet), and every recorded campaign name. */
export async function listRecipientNames(prisma: PrismaClient): Promise<RecipientNamesView> {
  const [ridings, associations, campaigns] = await Promise.all([
    prisma.riding.findMany({ orderBy: { ridingNumber: 'asc' }, select: { ridingNumber: true, name: true } }),
    prisma.associationName.findMany({ orderBy: { ridingNumber: 'asc' } }),
    prisma.campaignName.findMany({
      include: { period: { select: { name: true, startsAt: true } } },
      orderBy: [{ periodId: 'desc' }, { ridingNumber: 'asc' }],
    }),
  ]);
  const ridingName = (n: number) => ridings.find((r) => r.ridingNumber === n)?.name ?? null;
  const ridingNumbers = [...new Set([...ridings.map((r) => r.ridingNumber), ...associations.map((a) => a.ridingNumber)])].sort(
    (a, b) => a - b,
  );
  return {
    associations: ridingNumbers.map((n) => {
      const a = associations.find((x) => x.ridingNumber === n);
      return { ridingNumber: n, ridingName: ridingName(n), name: a?.name ?? null, updatedAt: a?.updatedAt.toISOString() ?? null };
    }),
    campaigns: campaigns.map((c) => ({
      periodId: c.periodId,
      periodName: c.period.name,
      ridingNumber: c.ridingNumber,
      ridingName: ridingName(c.ridingNumber),
      name: c.name,
      updatedAt: c.updatedAt.toISOString(),
    })),
  };
}

function cleanName(name: string): string {
  const trimmed = name.trim().replace(/\s+/g, ' ');
  if (!trimmed) throw new RecipientNameError('a legal name cannot be blank');
  return trimmed;
}

/** Record or update a constituency association's legal name. */
export async function setAssociationName(
  prisma: PrismaClient,
  input: { ridingNumber: number; name: string; actorUserId: string; reason: string },
): Promise<AssociationName> {
  const name = cleanName(input.name);
  return withChangeLog(prisma, { userId: input.actorUserId, reason: input.reason }, async (ctx) => {
    const before = await ctx.tx.associationName.findUnique({ where: { ridingNumber: input.ridingNumber } });
    const after = await ctx.tx.associationName.upsert({
      where: { ridingNumber: input.ridingNumber },
      create: { ridingNumber: input.ridingNumber, name },
      update: { name },
    });
    await ctx.log({
      subjectType: 'AssociationName',
      subjectId: String(input.ridingNumber),
      before: before ? { name: before.name } : null,
      after: { name: after.name },
    });
    return after;
  });
}

/** Record or update a campaign's legal name for one election period. */
export async function setCampaignName(
  prisma: PrismaClient,
  input: { periodId: number; ridingNumber: number; name: string; actorUserId: string; reason: string },
): Promise<CampaignName> {
  const name = cleanName(input.name);
  const period = await prisma.period.findUnique({ where: { id: input.periodId } });
  if (!period) throw new RecipientNameError(`no period ${input.periodId}`);
  if (period.kind === 'ANNUAL') {
    throw new RecipientNameError(`${period.name} is an annual period; a campaign belongs to an election period`);
  }
  const key = { periodId: input.periodId, ridingNumber: input.ridingNumber };
  return withChangeLog(prisma, { userId: input.actorUserId, reason: input.reason }, async (ctx) => {
    const before = await ctx.tx.campaignName.findUnique({ where: { periodId_ridingNumber: key } });
    const after = await ctx.tx.campaignName.upsert({
      where: { periodId_ridingNumber: key },
      create: { ...key, name },
      update: { name },
    });
    await ctx.log({
      subjectType: 'CampaignName',
      subjectId: `${input.periodId}:${input.ridingNumber}`,
      before: before ? { name: before.name } : null,
      after: { name: after.name },
    });
    return after;
  });
}
