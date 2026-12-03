import { describe, expect, it } from 'vitest';
import { contributionRoom, type ContributionForLimits, type ContributionLimitRow } from './contribution-limit.js';

const YEAR = 2026;
const limits: ContributionLimitRow[] = [
  { year: YEAR, bucket: 'PARTY', amountCents: 500_000 },
  { year: YEAR, bucket: 'CA', amountCents: 342_500 },
];

function c(over: Partial<ContributionForLimits>): ContributionForLimits {
  return {
    id: Math.random().toString(36).slice(2),
    amountCents: 10_000,
    goodsServices: false,
    entityKind: 'PARTY',
    ridingNumber: null,
    year: YEAR,
    candidateSelf: false,
    ...over,
  };
}

describe('contributionRoom', () => {
  it('subtracts what the donor gave to the same group this year', () => {
    const room = contributionRoom({
      year: YEAR,
      limits,
      contributions: [c({ amountCents: 120_000 }), c({ amountCents: 30_000 }), c({ amountCents: 99_000, year: 2025 })],
      target: { entityKind: 'PARTY', ridingNumber: null },
    });
    expect(room).toMatchObject({ bucket: 'PARTY', limitCents: 500_000, givenCents: 150_000, roomCents: 350_000 });
  });

  it('groups CA gifts per riding, as rule B2 does', () => {
    const contributions = [c({ entityKind: 'CA', ridingNumber: 5, amountCents: 300_000 })];
    expect(
      contributionRoom({ year: YEAR, limits, contributions, target: { entityKind: 'CA', ridingNumber: 5 } })?.roomCents,
    ).toBe(42_500);
    expect(
      contributionRoom({ year: YEAR, limits, contributions, target: { entityKind: 'CA', ridingNumber: 6 } })?.roomCents,
    ).toBe(342_500);
  });

  it('never goes below zero', () => {
    const room = contributionRoom({
      year: YEAR,
      limits,
      contributions: [c({ amountCents: 600_000 })],
      target: { entityKind: 'PARTY', ridingNumber: null },
    });
    expect(room?.roomCents).toBe(0);
  });

  it('has no cap when no limit is configured for the bucket', () => {
    const room = contributionRoom({
      year: YEAR,
      limits,
      contributions: [],
      target: { entityKind: 'LEADERSHIP', ridingNumber: null },
    });
    expect(room).toMatchObject({ bucket: 'LEADERSHIP', limitCents: null, roomCents: null });
  });
});
