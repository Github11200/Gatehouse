import { describe, expect, it } from "vitest";
import { parseCsv, parseCsvRecords, toCsv } from "../../src/domain/csv.js";
import { ApiError } from "../../src/errors.js";

describe("parseCsv", () => {
  it("parses BOM, quoted delimiters, escaped quotes and mixed line endings", () => {
    expect(parseCsv('\uFEFFname,note\r\nAlice,"hello, ""world""\nnext"\nBob,end\r\n')).toEqual([
      ["name", "note"], ["Alice", 'hello, "world"\nnext'], ["Bob", "end"],
    ]);
  });
  it("preserves empty fields and ignores only the final empty line", () => {
    expect(parseCsv('a,\n\n')).toEqual([["a", ""], [""]]);
    expect(parseCsv('""')).toEqual([[""]]);
  });
  it("rejects an unterminated quoted field", () => {
    expect(() => parseCsv('a,"oops')).toThrow(new ApiError("validation_error", "Malformed CSV"));
    try { parseCsv('"oops'); } catch (error) { expect(error).toMatchObject({ code: "validation_error" }); }
  });
  it("recovers the next record after an unterminated quoted field", () => {
    expect(parseCsvRecords(
      "email,name,ticket_type\r\n" +
      'first@example.com,"unterminated,GA\r\n' +
      "last@example.com,Last,GA",
    )).toEqual([
      { cells: ["email", "name", "ticket_type"] },
      { error: "Malformed CSV" },
      { cells: ["last@example.com", "Last", "GA"] },
    ]);
  });
  it("recovers a following record with a quoted name", () => {
    expect(parseCsvRecords(
      "email,name,ticket_type\r\n" +
      'first@example.com,"unterminated\r\n' +
      'last@example.com,"Last, Jr.",GA',
    )).toEqual([
      { cells: ["email", "name", "ticket_type"] },
      { error: "Malformed CSV" },
      { cells: ["last@example.com", "Last, Jr.", "GA"] },
    ]);
  });
  it("preserves a valid multiline field containing a row-shaped line", () => {
    const rows = [["email", "name", "ticket_type"], ["one@example.com", "First\nnext@example.com,Next,GA\nLast", "GA"]];
    expect(parseCsv(toCsv(rows))).toEqual(rows);
  });
});

describe("toCsv", () => {
  it("encodes fields and uses CRLF", () => {
    expect(toCsv([["a,b", 'a"b', "a\nb", null, 42], ["ok", ""]])).toBe('"a,b","a""b","a\nb",,42\r\nok,');
  });
  it("protects every string formula prefix, including quoted values", () => {
    expect(toCsv([["=1", "+2", "-3", "@x", "\tcmd", "\rcmd", '=a,"b"', -3]])).toBe("'=1,'+2,'-3,'@x,'\tcmd,\"'\rcmd\",\"'=a,\"\"b\"\"\",-3");
  });
  it("round trips ordinary data", () => {
    const rows = [["x", "a,b", "two\r\nlines", 'a"b'], ["", "last"]];
    expect(parseCsv(toCsv(rows))).toEqual(rows);
  });
  it("escapes a formula hidden behind Unicode whitespace (NBSP, ideographic space, vertical tab)", () => {
    expect(toCsv([[" =1+1"]])).toBe("' =1+1");
    expect(toCsv([["　@cmd"]])).toBe("'　@cmd");
    expect(toCsv([["\u000b-2"]])).toBe("'\u000b-2");
  });
});
