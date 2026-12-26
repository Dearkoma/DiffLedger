export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const input = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index]!;
    if (quoted) {
      if (char === '"') {
        if (input[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += char;
      }
      continue;
    }
    if (char === '"') {
      if (cell.length > 0) throw new TypeError('invalid CSV: quote inside unquoted cell');
      quoted = true;
    } else if (char === ',') {
      row.push(cell);
      cell = '';
    } else if (char === '\n') {
      row.push(cell);
      if (row.some((value) => value.length > 0)) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += char;
    }
  }
  if (quoted) throw new TypeError('invalid CSV: unterminated quote');
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    if (row.some((value) => value.length > 0)) rows.push(row);
  }
  return rows;
}

export function csvCell(value: string | null | undefined): string {
  const text = value ?? '';
  return /[",\n\r]/.test(text) || /^\s|\s$/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function csvInventory(text: string): { header: string[]; rows: string[][] } {
  const rows = parseCsv(text);
  if (rows.length === 0) throw new TypeError('CSV output is empty');
  const header = rows[0]!;
  if (new Set(header).size !== header.length) throw new TypeError('CSV has duplicate headers');
  for (const row of rows.slice(1)) {
    if (row.length !== header.length) throw new TypeError('CSV row width does not match header');
  }
  return { header, rows: rows.slice(1) };
}
