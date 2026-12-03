/**
 * A small RFC 4180 CSV reader for the CiviCRM history import (#191): quoted
 * fields, doubled quotes, commas and line breaks inside quotes, CRLF or LF
 * line endings, and a leading byte-order mark. The first row is the header;
 * each later row becomes a record keyed by header name, with its 1-based
 * line number in the file for error messages. Blank lines are skipped.
 */

export interface CsvRecord {
  line: number;
  values: Record<string, string>;
}

export interface CsvTable {
  header: string[];
  records: CsvRecord[];
}

export class CsvFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CsvFormatError';
  }
}

export function parseCsv(text: string): CsvTable {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: Array<{ line: number; cells: string[] }> = [];
  let cells: string[] = [];
  let cell = '';
  let quoted = false;
  let line = 1;
  let rowLine = 1;
  let i = 0;
  const endRow = () => {
    cells.push(cell);
    if (!(cells.length === 1 && cells[0] === '')) rows.push({ line: rowLine, cells });
    cells = [];
    cell = '';
  };
  while (i < src.length) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i += 1;
        continue;
      }
      if (ch === '\n') line += 1;
      cell += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      if (cell.length > 0) throw new CsvFormatError(`line ${line}: a quote in the middle of an unquoted field`);
      quoted = true;
      i += 1;
    } else if (ch === ',') {
      cells.push(cell);
      cell = '';
      i += 1;
    } else if (ch === '\r' || ch === '\n') {
      endRow();
      i += ch === '\r' && src[i + 1] === '\n' ? 2 : 1;
      line += 1;
      rowLine = line;
    } else {
      cell += ch;
      i += 1;
    }
  }
  if (quoted) throw new CsvFormatError(`line ${rowLine}: a quoted field is never closed`);
  if (cell.length > 0 || cells.length > 0) endRow();

  const [head, ...body] = rows;
  if (!head) return { header: [], records: [] };
  const header = head.cells.map((h) => h.trim());
  const records = body.map(({ line: l, cells: c }) => {
    if (c.length !== header.length) {
      throw new CsvFormatError(`line ${l}: ${c.length} fields, but the header has ${header.length}`);
    }
    const values: Record<string, string> = {};
    header.forEach((h, idx) => {
      values[h] = c[idx]!;
    });
    return { line: l, values };
  });
  return { header, records };
}
