import { ApiError } from "../errors.js";

export type CsvRecord = { cells: string[]; error?: undefined } | { cells?: undefined; error: string };

export function parseCsvRecords(text: string): CsvRecord[] {
  if (text.startsWith("\uFEFF")) text = text.slice(1);
  if (text.length === 0) return [];

  // From each position inside a quoted field, find the first unescaped quote.
  // Build the index once so malformed rows cannot cause repeated suffix scans.
  const nextQuote = new Int32Array(text.length + 2);
  nextQuote[text.length] = nextQuote[text.length + 1] = -1;
  for (let i = text.length - 1; i >= 0; i--) {
    if (text[i] !== '"') nextQuote[i] = nextQuote[i + 1];
    else nextQuote[i] = text[i + 1] === '"' ? nextQuote[i + 2] : i;
  }

  const rows: CsvRecord[] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let closed = false;
  let atStart = true;
  let malformed = false;
  const finish = (error = false) => {
    rows.push(error ? { error: "Malformed CSV" } : { cells: row });
    row = [];
    field = "";
    quoted = false;
    closed = false;
    atStart = true;
    malformed = false;
  };

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (malformed) {
      if (char === "\n" || char === "\r") {
        finish(true);
        if (char === "\r" && text[i + 1] === "\n") i++;
      }
      continue;
    }
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
          closed = true;
        }
      } else {
        field += char;
      }
    } else if (char === '"') {
      const end = nextQuote[i + 1];
      const following = text[end + 1];
      // If the quote cannot close legally, report this physical line and try
      // the next one. Syntactically valid multiline fields still take priority.
      if (!atStart || closed || end < 0 ||
          (following !== undefined && following !== "," && following !== "\n" && following !== "\r")) malformed = true;
      else {
        quoted = true;
        atStart = false;
      }
    } else if (char === "," || char === "\n" || char === "\r") {
      if (char === "\r" && text[i + 1] !== "\n") {
        finish(true);
        continue;
      }
      row.push(field);
      field = "";
      atStart = true;
      closed = false;
      if (char !== ",") {
        rows.push({ cells: row });
        row = [];
        if (char === "\r") i++;
      }
    } else {
      if (closed) malformed = true;
      else {
        field += char;
        atStart = false;
      }
    }
  }
  if (malformed || quoted) finish(true);
  else if (row.length > 0 || !atStart || closed) {
    row.push(field);
    rows.push({ cells: row });
  }
  return rows;
}

export function parseCsv(text: string): string[][] {
  return parseCsvRecords(text).map((record) => {
    if (record.error !== undefined) throw new ApiError("validation_error", "Malformed CSV");
    return record.cells;
  });
}

export function toCsv(rows: (string | number | null)[][]): string {
  return rows.map((row) => row.map((cell) => {
    let value = cell === null ? "" : String(cell);
    if (typeof cell === "string" && /^(?:[=+\-@\t\r]|[ \t\r\n]*[=+\-@＝＋－＠])/.test(cell)) value = "'" + value;
    return /[",\r\n]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value;
  }).join(",")).join("\r\n");
}
