export interface OutputChunk { stream: string; text: string }
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export class OutputBuffer {
  readonly chunks: OutputChunk[] = [];
  truncated = false;
  private length = 0;
  private readonly limit: number;

  constructor(limit = 1024 * 1024) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Output limit must be a positive integer.");
    this.limit = limit;
  }

  append(chunk: OutputChunk): void {
    const previous = this.chunks.at(-1);
    if (previous?.stream === chunk.stream) previous.text += chunk.text;
    else this.chunks.push({ ...chunk });
    this.length += chunk.text.length;
    while (this.length > this.limit || this.chunks.length > 1500) {
      const first = this.chunks[0];
      const excess = this.length - this.limit;
      const removed = excess > 0 && excess < first.text.length ? excess : first.text.length;
      first.text = first.text.slice(removed);
      this.length -= removed;
      if (!first.text) this.chunks.shift();
      this.truncated = true;
    }
  }

  get text(): string { return this.chunks.map((chunk) => chunk.text).join(""); }
  get stdout(): string { return this.chunks.filter((chunk) => chunk.stream === "stdout").map((chunk) => chunk.text).join(""); }
}

function isJsonValue(value: unknown): value is JsonValue {
  const pending: unknown[] = [value];
  while (pending.length) {
    const item = pending.pop();
    if (item === null || typeof item === "string" || typeof item === "number" || typeof item === "boolean") continue;
    if (typeof item !== "object") return false;
    for (const child of Object.values(item)) pending.push(child);
  }
  return true;
}

function withoutTrailingCommas(text: string): string {
  const parts: string[] = [];
  let start = 0;
  let quoted = false;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (quoted) {
      if (character === "\\") index++;
      else if (character === '"') quoted = false;
      continue;
    }
    if (character === '"') { quoted = true; continue; }
    if (character !== ",") continue;
    let next = index + 1;
    let previous = index - 1;
    while (next < text.length && " \t\r\n".includes(text[next])) next++;
    while (previous >= 0 && " \t\r\n".includes(text[previous])) previous--;
    if ((text[next] === "]" || text[next] === "}") && previous >= 0 && !"[{,:".includes(text[previous])) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.join("");
}

export function parseResult(output: OutputBuffer): JsonValue | undefined {
  if (output.truncated) return undefined;
  try {
    const value: unknown = JSON.parse(withoutTrailingCommas(output.stdout));
    return isJsonValue(value) ? value : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}
