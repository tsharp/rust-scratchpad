import type { Diagnostic } from "vscode-languageserver-types";
import { OutputBuffer, parseResult, type JsonValue, type OutputChunk } from "../results/output";
import { element } from "./dom";

export const resultsMarkup = `
  <section class="results" aria-label="Query results">
    <header class="results-toolbar">
      <div role="tablist" aria-label="Results views">
        <button id="data-tab" role="tab" aria-controls="data" aria-selected="false" title="Table view of JSON or JSON-shaped Debug output" disabled>Results</button>
        <button id="output-tab" role="tab" aria-controls="output" aria-selected="true">Output</button>
        <button id="problems-tab" role="tab" aria-controls="problems" aria-selected="false">Problems <span id="problem-count" class="count">0</span></button>
      </div>
      <span id="run-status" role="status"></span>
      <button id="copy-output" class="icon-button" title="Copy output" aria-label="Copy output"><svg viewBox="0 0 20 20" aria-hidden="true"><rect x="7" y="6" width="10" height="11" rx="1"/><path d="M13 6V3H3v11h4"/></svg></button>
      <button id="clear-output" class="icon-button" title="Clear output" aria-label="Clear output"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 5h14M8 5V3h4v2M5 5l1 12h8l1-12M8 8v6m4-6v6"/></svg></button>
    </header>
    <div id="data" role="tabpanel" aria-labelledby="data-tab" hidden></div>
    <div id="output" role="tabpanel" aria-labelledby="output-tab" aria-label="Process output"></div>
    <div id="problems" role="tabpanel" aria-labelledby="problems-tab" hidden></div>
  </section>
`;

type Tab = "data" | "output" | "problems";
interface Session { output: OutputBuffer; data?: JsonValue; status: string; tab: Tab }
const isRecord = (value: JsonValue): value is { [key: string]: JsonValue } =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function valueNode(value: JsonValue, budget: { remaining: number }, depth = 0): HTMLElement {
  const node = document.createElement("span");
  if (--budget.remaining < 0 || depth > 6) {
    node.textContent = "[display limit]";
    return node;
  }
  if (value === null || typeof value !== "object") {
    node.className = `value-${value === null ? "null" : typeof value}`;
    node.textContent = typeof value === "string" ? JSON.stringify(value) : String(value);
    return node;
  }
  const details = document.createElement("details");
  const summary = document.createElement("summary");
  const entries = Object.entries(value);
  summary.textContent = `${Array.isArray(value) ? "Array" : "Object"} (${entries.length})`;
  details.append(summary);
  const children = document.createElement("dl");
  for (const [key, child] of entries.slice(0, 50)) {
    if (budget.remaining <= 0) break;
    const term = document.createElement("dt");
    term.textContent = key;
    const description = document.createElement("dd");
    description.append(valueNode(child, budget, depth + 1));
    children.append(term, description);
  }
  if (entries.length > 50 || budget.remaining <= 0) {
    const limit = document.createElement("p");
    limit.className = "muted";
    limit.textContent = "Additional values omitted from this view. Full text is in Output.";
    children.append(limit);
  }
  details.append(children);
  return details;
}

function renderData(value: JsonValue): void {
  const host = element("data");
  host.replaceChildren();
  const budget = { remaining: 2000 };
  if (value === null || typeof value !== "object") {
    host.append(valueNode(value, budget));
    return;
  }
  const table = document.createElement("table");
  const head = table.createTHead().insertRow();
  const body = table.createTBody();
  const entries = Object.entries(value);
  const visible = entries.slice(0, 200);
  const records = Array.isArray(value) && visible.length > 0 && visible.every(([, item]) => isRecord(item));
  const allKeys = records ? [...new Set(visible.flatMap(([, item]) => isRecord(item) ? Object.keys(item) : []))] : ["Value"];
  const keys = allKeys.slice(0, 20);
  for (const title of [Array.isArray(value) ? "#" : "Key", ...keys]) {
    const cell = document.createElement("th");
    cell.scope = "col";
    cell.textContent = title;
    head.append(cell);
  }
  for (const [key, item] of visible) {
    const row = body.insertRow();
    row.insertCell().textContent = key;
    for (const column of keys) {
      const cell = row.insertCell();
      const child = records && isRecord(item) ? Object.hasOwn(item, column) ? item[column] : undefined : item;
      if (child === undefined) cell.textContent = "--";
      else cell.append(valueNode(child, budget));
    }
  }
  host.append(table);
  if (entries.length > 200 || allKeys.length > 20 || budget.remaining <= 0) {
    const limit = document.createElement("p");
    limit.className = "muted";
    limit.textContent = "Results view is limited to 200 rows, 20 columns and 2,000 values. Full text is in Output.";
    host.append(limit);
  }
}

export class ResultsView {
  private readonly sessions = new Map<string, Session>();
  private currentId = "";
  private scheduled = false;

  constructor(reveal: (line: number, column: number) => void, report: (error: unknown) => void) {
    for (const tab of ["data", "output", "problems"] as const) {
      element(`${tab}-tab`).onclick = () => this.show(tab);
      element(`${tab}-tab`).onkeydown = (event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        const tabs = ["data", "output", "problems"].map((name) => element<HTMLButtonElement>(`${name}-tab`)).filter((button) => !button.disabled);
        const index = tabs.indexOf(element<HTMLButtonElement>(`${tab}-tab`));
        const next = tabs[(index + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
        next.click();
        next.focus();
      };
    }
    element("clear-output").onclick = () => {
      this.session.output = new OutputBuffer();
      this.session.data = undefined;
      this.render();
      this.show("output");
    };
    element("copy-output").onclick = () => { void navigator.clipboard.writeText(this.session.output.text).catch(report); };
    this.reveal = reveal;
  }

  private readonly reveal: (line: number, column: number) => void;

  private get session(): Session {
    const session = this.sessions.get(this.currentId);
    if (!session) throw new Error("No results session selected.");
    return session;
  }

  select(id: string): void {
    this.currentId = id;
    const session = this.sessions.get(id) ?? { output: new OutputBuffer(), status: "", tab: "output" };
    this.sessions.delete(id);
    this.sessions.set(id, session);
    while (this.sessions.size > 10) this.sessions.delete(this.sessions.keys().next().value!);
    this.render();
  }

  remove(id: string): void { this.sessions.delete(id); }

  start(status: string): void {
    this.session.output = new OutputBuffer();
    this.session.data = undefined;
    this.session.status = status;
    this.session.tab = "output";
    this.render();
  }

  append(chunk: OutputChunk): void {
    this.session.output.append(chunk);
    if (this.scheduled) return;
    this.scheduled = true;
    requestAnimationFrame(() => { this.scheduled = false; this.renderOutput(); });
  }

  finish(status: string, success: boolean): void {
    this.session.status = status;
    if (success) this.session.data = parseResult(this.session.output);
    if (this.session.data !== undefined) this.session.tab = "data";
    this.render();
  }

  diagnostics(items: Diagnostic[], prefix: number): void {
    const list = element("problems");
    list.replaceChildren();
    const visible = items.filter((item) => item.range.start.line >= prefix);
    element("problem-count").textContent = String(visible.length);
    if (!visible.length) {
      const empty = document.createElement("p");
      empty.className = "muted";
      empty.textContent = "No diagnostics";
      list.append(empty);
    }
    for (const item of visible) {
      const line = item.range.start.line - prefix + 1;
      const button = document.createElement("button");
      button.className = `diagnostic${item.severity === 1 ? " error" : ""}`;
      button.textContent = `${line}:${item.range.start.character + 1}  ${item.message}`;
      button.onclick = () => this.reveal(line, item.range.start.character + 1);
      list.append(button);
    }
  }

  private show(tab: Tab): void {
    this.session.tab = tab;
    for (const name of ["data", "output", "problems"]) {
      element(name).hidden = tab !== name;
      element(`${name}-tab`).setAttribute("aria-selected", String(tab === name));
      element(`${name}-tab`).tabIndex = tab === name ? 0 : -1;
    }
  }

  private render(): void {
    this.renderOutput();
    element("run-status").textContent = this.session.status;
    element("run-status").title = this.session.status;
    element<HTMLButtonElement>("data-tab").disabled = this.session.data === undefined;
    element("data").replaceChildren();
    if (this.session.data !== undefined) renderData(this.session.data);
    this.show(this.session.tab);
  }

  private renderOutput(): void {
    const output = element("output");
    const follow = output.scrollHeight - output.scrollTop - output.clientHeight < 48;
    output.replaceChildren();
    if (this.session.output.truncated) {
      const notice = document.createElement("span");
      notice.className = "output-system";
      notice.textContent = "[Earlier output omitted from this view]\n";
      output.append(notice);
    }
    for (const chunk of this.session.output.chunks) {
      const span = document.createElement("span");
      span.className = `output-${chunk.stream}`;
      span.textContent = chunk.text;
      output.append(span);
    }
    element<HTMLButtonElement>("clear-output").disabled = element<HTMLButtonElement>("copy-output").disabled = !this.session.output.chunks.length;
    if (follow) output.scrollTop = output.scrollHeight;
  }
}
