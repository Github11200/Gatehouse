import { ApiError } from "../errors.js";

export function parseCsv(text: string): string[][] {
  if (text.startsWith("\uFEFF")) text = text.slice(1);
  if (text.length === 0) return [];

  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let closed = false;
  let atStart = true;
  const malformed = () => new ApiError("validation_error", "Malformed CSV");

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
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
      if (!atStart || closed) throw malformed();
      quoted = true;
      atStart = false;
    } else if (char === "," || char === "\n" || char === "\r") {
      if (char === "\r" && text[i + 1] !== "\n") throw malformed();
      row.push(field);
      field = "";
      atStart = true;
      closed = false;
      if (char !== ",") {
        rows.push(row);
        row = [];
        if (char === "\r") i++;
      }
    } else {
      if (closed) throw malformed();
      field += char;
      atStart = false;
    }
  }
  if (quoted) throw malformed();
  if (row.length > 0 || !atStart || closed) rows.push([...row, field]);
  return rows;
}

export function toCsv(rows: (string | number | null)[][]): string {
  return rows.map((row) => row.map((cell) => {
    let value = cell === null ? "" : String(cell);
    if (typeof cell === "string" && /^[=+\-@\t\r]/.test(cell)) value = "'" + value;
    return /[",\r\n]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value;
  }).join(",")).join("\r\n");
}
