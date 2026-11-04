import { describe, expect, it } from "vitest";
import { OutputBuffer, parseResult } from "./output";

describe("bounded process output", () => {
  it("coalesces streams without mutating incoming events", () => {
    const output = new OutputBuffer(100);
    const chunk = { stream: "stdout", text: "hello" };
    output.append(chunk);
    output.append({ stream: "stdout", text: " world" });
    output.append({ stream: "stderr", text: "warning" });
    expect(chunk.text).toBe("hello");
    expect(output.chunks).toHaveLength(2);
    expect(output.stdout).toBe("hello world");
  });

  it("bounds a single large chunk and preserves the newest tail", () => {
    const output = new OutputBuffer(5);
    output.append({ stream: "stdout", text: "123456789" });
    expect(output.text).toBe("56789");
    expect(output.truncated).toBe(true);
    output.append({ stream: "stderr", text: "ab" });
    expect(output.text).toBe("789ab");
  });

  it("bounds alternating-stream nodes as well as text length", () => {
    const output = new OutputBuffer();
    for (let i = 0; i < 1600; i++) output.append({ stream: i % 2 ? "stdout" : "stderr", text: "x" });
    expect(output.chunks).toHaveLength(1500);
    expect(output.truncated).toBe(true);
  });

  it("does not interpret stderr, mixed text, or truncated stdout as structured data", () => {
    const output = new OutputBuffer(10);
    output.append({ stream: "stderr", text: "[1]" });
    expect(parseResult(output)).toBeUndefined();
    output.append({ stream: "stdout", text: "log\n[1]" });
    expect(parseResult(output)).toBeUndefined();
    output.append({ stream: "stdout", text: "\n[2]" });
    expect(parseResult(output)).toBeUndefined();
  });

  it("recognizes complete JSON stdout and preserves nested values", () => {
    const output = new OutputBuffer();
    output.append({ stream: "system", text: "Building..." });
    output.append({ stream: "stdout", text: '[{"name":"<script>","values":[1,2],"__proto__":42}]\n' });
    expect(parseResult(output)).toEqual([{ name: "<script>", values: [1, 2], ["__proto__"]: 42 }]);
  });

  it("recognizes pretty Debug lists without changing quoted commas or escapes", () => {
    const output = new OutputBuffer();
    output.append({ stream: "stdout", text: '[\n2,\n4,\n["literal,]", "quote\\\" then,]", "slash\\\\",],\n]\n' });
    expect(parseResult(output)).toEqual([2, 4, ["literal,]", 'quote" then,]', "slash\\"]]);
  });

  it("does not turn missing values or arbitrary Rust Debug objects into JSON", () => {
    for (const text of ["[,]", "[1,,]", '{"key":,}', "Point { x: 1, y: 2 }", "[Some(1),]"]) {
      const output = new OutputBuffer();
      output.append({ stream: "stdout", text });
      expect(parseResult(output)).toBeUndefined();
    }
  });
});
