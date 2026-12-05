import { describe, expect, it } from "vitest";
import { parseCsv, toCsv } from "../../src/domain/csv.js";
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
});
