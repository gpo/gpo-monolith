import { describe, expect, it } from 'vitest';
import { CsvFormatError, parseCsv } from './csv.js';

describe('parseCsv', () => {
  it('reads quoted fields, doubled quotes, and line breaks inside quotes', () => {
    const t = parseCsv('﻿a,b,c\r\n1,"x, ""y""",z\r\n2,"two\nlines",\r\n\r\n');
    expect(t.header).toEqual(['a', 'b', 'c']);
    expect(t.records).toEqual([
      { line: 2, values: { a: '1', b: 'x, "y"', c: 'z' } },
      { line: 3, values: { a: '2', b: 'two\nlines', c: '' } },
    ]);
  });

  it('reads a last row with no line ending', () => {
    expect(parseCsv('a,b\n1,2').records).toEqual([{ line: 2, values: { a: '1', b: '2' } }]);
  });

  it('refuses a row with the wrong number of fields', () => {
    expect(() => parseCsv('a,b\n1,2,3\n')).toThrow(CsvFormatError);
  });

  it('refuses an unclosed quote', () => {
    expect(() => parseCsv('a\n"open\n')).toThrow(/never closed/);
  });
});
