import {
  contributionRoom,
  contributionYear,
  isEntityEligible,
  resolvePeriod,
  type ContributionForLimits,
  type ContributionLimitRow,
  type EntityKind,
  type PeriodRow,
} from '@gpo/tax-receipts-core';
import type { AbilityUser } from '../auth/abilities.js';
import type { PrismaClient } from '../generated/prisma/index.js';
import { loadPeriods } from '../sync/mirror-sweep.js';

/**
 * What a card payment can be given to, and how much room the donor has left
 * for each (virtual terminal, #183).
 *
 * Offered entities are the ones active and registered with Elections Ontario
 * right now, by the same rule as validation A3 (`isEntityEligible`): the
 * party; a constituency association for each active riding; a campaign only
 * while an election period covers its riding (so a riding with no
 * by-election never shows one); and each active leadership contestant. A
 * user scoped to some ridings sees only their ridings' associations and
 * campaigns. Party and leadership stay open to them until the riding-scope
 * issue (#182) decides otherwise.
 *
 * Room is worked out when the modal opens and counts pending contributions
 * as well as confirmed ones. It is a cap in the form only: the server never
 * refuses a payment over it, and any excess is caught afterwards by rule B2.
 * Room is grouped exactly as B2 groups limits (`contributionRoom`).
 */

export interface RoomFigures {
  bucket: string;
  /** null when no limit is configured for the bucket this year */
  limitCents: number | null;
  givenCents: number;
  roomCents: number | null;
}

export interface ChargeEntityOption {
  /** stable id for the form: `PARTY`, `CA:12`, `CAMPAIGN:12`, `LEADERSHIP:<contestant id>` */
  key: string;
  entityKind: EntityKind;
  ridingNumber: number | null;
  leadershipContestantId: string | null;
  label: string;
  periodId: number;
  periodName: string;
  /** monthly giving is offered to the party and associations only */
  monthlyAllowed: boolean;
  room: RoomFigures | null;
  /** 1/12 of the annual limit; null when there is no limit */
  monthlyCapCents: number | null;
}

export interface RoomSummaryRow {
  label: string;
  room: RoomFigures | null;
}

export interface ChargeOptions {
  year: number;
  options: ChargeEntityOption[];
  /** room for every limit category, shown before an entity is picked */
  summary: RoomSummaryRow[];
}

export function optionKey(o: { entityKind: EntityKind; ridingNumber: number | null; leadershipContestantId: string | null }): string {
  if (o.entityKind === 'PARTY') return 'PARTY';
  if (o.entityKind === 'LEADERSHIP') return `LEADERSHIP:${o.leadershipContestantId}`;
  return `${o.entityKind}:${o.ridingNumber}`;
}

/** The donor's contributions that count toward this year's room: confirmed
 *  and pending alike. */
async function donorRows(prisma: PrismaClient, contactId: string, year: number): Promise<ContributionForLimits[]> {
  const rows = await prisma.contribution.findMany({
    where: {
      contactId,
      status: { in: ['ACTIVE', 'PENDING'] },
      // loose UTC bound refined by contributionYear (ET), as validation does
      acceptedAt: { gte: new Date(Date.UTC(year - 1, 11, 30)), lt: new Date(Date.UTC(year + 1, 0, 2)) },
    },
    select: { id: true, amountCents: true, goodsServices: true, entityKind: true, ridingNumber: true, acceptedAt: true },
  });
  return rows
    .filter((r) => contributionYear(r.acceptedAt) === year)
    .map((r) => ({
      id: r.id,
      amountCents: r.amountCents,
      goodsServices: r.goodsServices,
      entityKind: r.entityKind,
      ridingNumber: r.ridingNumber,
      year,
      candidateSelf: false,
    }));
}

function figures(
  year: number,
  limits: ContributionLimitRow[],
  contributions: ContributionForLimits[],
  target: { entityKind: EntityKind; ridingNumber: number | null },
): RoomFigures | null {
  const room = contributionRoom({ year, limits, contributions, target });
  return room
    ? { bucket: room.bucket, limitCents: room.limitCents, givenCents: room.givenCents, roomCents: room.roomCents }
    : null;
}

function periodFor(periods: PeriodRow[], now: Date, ridingNumber: number | null): PeriodRow | null {
  try {
    return resolvePeriod(now, periods, { ridingNumber });
  } catch {
    return null; // ambiguous periods: offer nothing rather than guess
  }
}

export async function loadChargeOptions(
  prisma: PrismaClient,
  input: { contactId: string; user: Pick<AbilityUser, 'allRidings' | 'ridingGrants'>; now: Date },
): Promise<ChargeOptions> {
  const { now, user } = input;
  const year = contributionYear(now);
  const [periods, ridings, contestants, limitRows, contributions] = await Promise.all([
    loadPeriods(prisma),
    prisma.riding.findMany({ where: { active: true }, orderBy: { ridingNumber: 'asc' } }),
    prisma.leadershipContestant.findMany({ where: { active: true }, orderBy: { name: 'asc' } }),
    prisma.contributionLimit.findMany({ where: { year } }),
    donorRows(prisma, input.contactId, year),
  ]);
  const limits: ContributionLimitRow[] = limitRows.map((l) => ({ year: l.year, bucket: l.bucket, amountCents: l.amountCents }));
  const inScope = (riding: number) => user.allRidings || user.ridingGrants.includes(riding);
  const options: ChargeEntityOption[] = [];

  const push = (
    entityKind: EntityKind,
    ridingNumber: number | null,
    leadershipContestantId: string | null,
    label: string,
  ) => {
    const period = periodFor(periods, now, ridingNumber);
    if (!period) return;
    const riding = ridingNumber === null ? undefined : ridings.find((r) => r.ridingNumber === ridingNumber);
    if (!isEntityEligible(entityKind, ridingNumber, period, riding)) return;
    const room = figures(year, limits, contributions, { entityKind, ridingNumber });
    const monthlyAllowed = entityKind === 'PARTY' || entityKind === 'CA';
    options.push({
      key: optionKey({ entityKind, ridingNumber, leadershipContestantId }),
      entityKind,
      ridingNumber,
      leadershipContestantId,
      label,
      periodId: period.id,
      periodName: period.name,
      monthlyAllowed,
      room,
      monthlyCapCents: monthlyAllowed && room?.limitCents != null ? Math.floor(room.limitCents / 12) : null,
    });
  };

  push('PARTY', null, null, 'Green Party of Ontario');
  for (const r of ridings) {
    if (inScope(r.ridingNumber)) push('CA', r.ridingNumber, null, `Constituency association: ${r.ridingNumber} ${r.name}`);
  }
  for (const r of ridings) {
    if (inScope(r.ridingNumber)) push('CAMPAIGN', r.ridingNumber, null, `Campaign: ${r.ridingNumber} ${r.name}`);
  }
  for (const c of contestants) push('LEADERSHIP', null, c.id, `Leadership contestant: ${c.name}`);

  // The summary: one row per limit category. Associations are limited per
  // riding (as B2 groups them), so list the ones the donor has given to and
  // one row for every other association.
  const summary: RoomSummaryRow[] = [];
  summary.push({ label: 'Party', room: figures(year, limits, contributions, { entityKind: 'PARTY', ridingNumber: null }) });
  const caGiven = [...new Set(contributions.filter((c) => c.entityKind === 'CA').map((c) => c.ridingNumber))]
    .filter((n): n is number => n !== null)
    .sort((a, b) => a - b);
  const ridingName = (n: number) => ridings.find((r) => r.ridingNumber === n)?.name ?? '';
  for (const n of caGiven) {
    summary.push({
      label: `Constituency association: ${n} ${ridingName(n)}`.trim(),
      room: figures(year, limits, contributions, { entityKind: 'CA', ridingNumber: n }),
    });
  }
  if (ridings.some((r) => !caGiven.includes(r.ridingNumber))) {
    summary.push({
      label: caGiven.length > 0 ? 'Any other constituency association' : 'Each constituency association',
      room: figures(year, limits, [], { entityKind: 'CA', ridingNumber: null }),
    });
  }
  for (const o of options.filter((o) => o.entityKind === 'CAMPAIGN')) {
    summary.push({ label: o.label, room: o.room });
  }
  if (contestants.length > 0) {
    summary.push({
      label: 'Leadership contest',
      room: figures(year, limits, contributions, { entityKind: 'LEADERSHIP', ridingNumber: null }),
    });
  }
  return { year, options, summary };
}
