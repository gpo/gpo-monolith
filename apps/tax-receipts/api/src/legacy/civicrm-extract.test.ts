import { describe, expect, it } from 'vitest';
import { parseDollars, readCivicrmExtract, receiptNumberDigits, receiptsInReplacementOrder } from './civicrm-extract.js';
import { sampleExtract } from '../test/civicrm-extract.js';

describe('parseDollars', () => {
  it('reads amounts as exports write them', () => {
    expect(parseDollars('25')).toBe(2500);
    expect(parseDollars('$1,234.5')).toBe(123450);
    expect(parseDollars('0.07')).toBe(7);
    expect(parseDollars('-5')).toBeNull();
    expect(parseDollars('1.234')).toBeNull();
    expect(parseDollars('')).toBeNull();
  });
});

describe('receiptNumberDigits', () => {
  it('reads the trailing number', () => {
    expect(receiptNumberDigits('402100')).toBe(402100);
    expect(receiptNumberDigits('GPO-00402509')).toBe(402509);
    expect(receiptNumberDigits('EO-A')).toBeNull();
  });
});

describe('readCivicrmExtract (#191)', () => {
  it('reads a clean extract and flags the anomalies it keeps', () => {
    const { extract, errors, warnings } = readCivicrmExtract(sampleExtract());
    expect(errors).toEqual([]);
    expect(extract.contributors.map((c) => c.contributorId)).toEqual(['1234', '5678', '91']);
    expect(extract.contributors[1]).toMatchObject({ name: 'Acme Hardware Ltd', lastName: 'Acme Hardware Ltd', contributorType: 'C' });
    expect(extract.contributions).toHaveLength(5);
    expect(extract.contributions[1]).toMatchObject({
      contributionId: '9002',
      entityKind: 'CA',
      ridingNumber: 47,
      amountCents: 30_000,
      acceptedAt: new Date('2019-06-02T04:00:00.000Z'),
    });
    expect(extract.receipts.find((r) => r.receiptNumber === '402101')).toMatchObject({
      status: 'CANCELLED',
      replacedBy: '402102',
    });
    expect(extract.periods).toEqual([
      expect.objectContaining({
        id: 50,
        kind: 'ANNUAL',
        startsAt: new Date('2019-01-01T05:00:00.000Z'),
        endsAt: new Date('2020-01-01T05:00:00.000Z'),
      }),
    ]);
    const messages = warnings.map((w) => w.message);
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.stringContaining('contributor type C'),
        'contribution 9005 has no receipt in receipts.csv',
        expect.stringContaining('receipt 402104: has no complete address'),
      ]),
    );
  });

  it('reports every row it cannot read, with its file and line', () => {
    const files = sampleExtract();
    files.contributions += '9100,1234,abc,2019-13-01,50,X,,,,,,\n';
    files.receipts += '402200,77,2019-02-01,Q,9999:5,,,,,,,,\n';
    files.contributors += '12000000,Too,Big,,,,,,,,\n';
    const { errors } = readCivicrmExtract(files);
    const text = errors.map((e) => `${e.file}:${e.line} ${e.message}`);
    expect(text).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^contributions\.csv:7 contribution 9100: amount "abc"/),
        expect.stringMatching(/^contributions\.csv:7 contribution 9100: received_date/),
        expect.stringMatching(/^contributions\.csv:7 contribution 9100: entity "X"/),
        expect.stringMatching(/^receipts\.csv:\d+ receipt 402200: status "Q"/),
        expect.stringMatching(/^contributors\.csv:\d+ contact_id "12000000"/),
      ]),
    );
  });

  it('refuses receipts that would break an invariant', () => {
    const files = sampleExtract();
    // a second live receipt for contribution 9001, which 402100 already covers in full
    files.receipts += '402300,1234,2020-02-01,I,9001:10,,,,,,,,\n';
    // a receipt across two entities
    files.receipts += '402301,1234,2020-02-01,I,9003:1;9002:1,,,,,,,,\n';
    // a replacement that does not exist
    files.receipts += '402302,1234,2020-02-01,C,9005:1,,,,,,,,402999\n';
    const { errors } = readCivicrmExtract(files);
    const messages = errors.map((e) => e.message);
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.stringContaining('contribution 9001: issued and lost receipts together cover 110'),
        'receipt 402301: covers contributions to different periods, entities, ridings, or contestants',
        'receipt 402302: replaced_by 402999 is not in receipts.csv',
      ]),
    );
  });

  it('names a missing column', () => {
    const files = sampleExtract();
    files.receipts = 'receipt_number,contact_id\n';
    expect(readCivicrmExtract(files).errors).toEqual([
      { file: 'receipts.csv', line: 0, message: 'missing columns issue_date, status, allocations' },
    ]);
  });
});

describe('receiptsInReplacementOrder', () => {
  it('puts each receipt after the one it replaced', () => {
    const r = (receiptNumber: string, replacedBy: string | null) =>
      ({ receiptNumber, replacedBy }) as Parameters<typeof receiptsInReplacementOrder>[0][number];
    const ordered = receiptsInReplacementOrder([r('C', null), r('B', 'C'), r('A', 'B'), r('X', null)]);
    expect(ordered.map((x) => x.receiptNumber)).toEqual(['A', 'X', 'B', 'C']);
  });
});
