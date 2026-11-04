import { describe, expect, it } from "vitest";
import { formatBytes, initialPad, prefixLines } from "./types";
import { mapRange } from "./editor/language";

describe("editor source mapping", () => {
  it("maps UTF-16 columns without changing their units", () => {
    expect(mapRange({ start: { line: 2, character: 4 }, end: { line: 2, character: 6 } }, 2, 1))
      .toEqual({ startLineNumber: 1, startColumn: 5, endLineNumber: 1, endColumn: 7 });
  });
  it("does not map generated wrapper code into the user's editor", () => {
    expect(mapRange({ start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, 2, 1)).toBeUndefined();
    expect(mapRange({ start: { line: 3, character: 0 }, end: { line: 3, character: 1 } }, 2, 1)).toBeUndefined();
  });
  it("uses the backend wrapper offsets for each mode", () => {
    expect(["expression", "statements", "program"].map((mode) => prefixLines(mode as "expression" | "statements" | "program"))).toEqual([2, 1, 0]);
  });
});

describe("scratchpad helpers", () => {
  it("creates independent documents", () => {
    const a = initialPad();
    const b = initialPad();
    expect(a.id).not.toBe(b.id);
    a.dependencies.push({ name: "serde", version: "1", features: [], defaultFeatures: true });
    expect(b.dependencies).toHaveLength(0);
  });
  it("formats cache units", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1024)).toBe("1.0 KiB");
    expect(formatBytes(1024 ** 2)).toBe("1.0 MiB");
    expect(formatBytes(2 * 1024 ** 3)).toBe("2.00 GiB");
  });
});
