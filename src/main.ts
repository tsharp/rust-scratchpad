import "./styles.css";
import * as monaco from "monaco-editor/editor/editor.api";
import "monaco-editor/languages/definitions/rust/register";
import "monaco-editor/editor/contrib/suggest/browser/suggestController";
import "monaco-editor/editor/contrib/hover/browser/hoverContribution";
import "monaco-editor/editor/contrib/find/browser/findController";
import "monaco-editor/editor/contrib/bracketMatching/browser/bracketMatching";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { Diagnostic } from "vscode-languageserver-types";
import { applyDiagnostics, installLanguage } from "./language";
import { formatBytes, initialPad, prefixLines, type CacheStats, type Library, type Mode, type OutputEvent, type Pad, type RunResult } from "./types";

self.MonacoEnvironment = { getWorker: () => new EditorWorker() };

document.querySelector<HTMLDivElement>("#app")!.innerHTML = `
  <aside class="library">
    <div class="brand"><div class="brand-mark">r<span>p</span></div><div>Rpad<small>A little room for Rust.</small></div></div>
    <div class="section-heading">YOUR SCRATCHPADS <button id="new-pad" class="icon-button" title="New scratchpad" aria-label="New scratchpad">+</button></div>
    <nav id="pads" aria-label="Saved scratchpads"></nav>
    <div class="library-bottom"><span class="local-dot"></span> Local by design<p>Your code stays on this machine.<br>No account. No cloud runtime.</p></div>
  </aside>
  <main>
    <header class="topbar"><div class="breadcrumb">Workspace <span>/</span> <strong>Scratchpad</strong></div><span class="tag">RUST, WITHOUT THE CEREMONY</span></header>
    <section class="query-header">
      <div class="title-row"><input id="pad-title" aria-label="Scratchpad title" maxlength="256" /><span id="save-status" class="subtle">Saved locally</span></div>
      <div class="toolbar"><div class="mode-group" role="group" aria-label="Query mode">
        <button data-mode="expression">Expression</button><button data-mode="statements">Statements</button><button data-mode="program">Program</button>
      </div><div class="run-actions"><span class="shortcut">Ctrl + Enter</span><button id="stop" class="secondary" disabled>Stop</button><button id="run" class="primary"><span aria-hidden="true">▶</span> Run query</button></div></div>
    </section>
    <div id="notice" role="alert" hidden></div>
    <section class="workbench">
      <div class="code-and-results">
        <div class="panel-label"><span><span class="rust-dot"></span> query.rs</span><span id="mode-help">The value of your expression is printed automatically.</span></div>
        <div id="editor" aria-label="Rust source editor"></div>
        <section class="results">
          <div class="results-toolbar"><div><button id="output-tab" class="result-tab active">Results</button><button id="problems-tab" class="result-tab">Problems <span id="problem-count">0</span></button></div><div><span id="run-status">Ready when you are</span><button id="clear-output" class="text-button">Clear</button><button id="copy-output" class="text-button">Copy</button></div></div>
          <div id="output" role="log" aria-live="polite"><div class="empty-output"><span>↳</span><strong>Small idea. Real Rust.</strong><p>Run a query to see its output here.</p></div></div>
          <div id="problems" hidden></div>
        </section>
      </div>
      <aside class="inspector">
        <section class="inspector-section"><div class="section-heading">CRATES <span id="crate-count" class="count">0</span></div><p class="section-description">Pick a crate. We'll handle Cargo.</p><div id="dependencies"></div>
          <form id="crate-form">
            <label for="crate-name">Crate name</label><input id="crate-name" placeholder="e.g. serde_json" required pattern="[A-Za-z][A-Za-z0-9_-]*" maxlength="64" />
            <div class="form-pair"><div><label for="crate-version">Version</label><input id="crate-version" value="1" required /></div><div><label for="crate-features">Features</label><input id="crate-features" placeholder="derive, …" /></div></div>
            <label class="checkbox-label"><input id="default-features" type="checkbox" checked /> Default features</label>
            <button type="submit" class="secondary full-width" id="add-crate">+ Add & prebuild</button>
          </form>
          <button id="prebuild" class="text-button full-width">Prebuild dependencies</button>
          <p class="fine-print">Downloaded once. Compiled locally. Reused across pads with the same dependencies.</p>
        </section>
        <section class="inspector-section cache-section"><div class="section-heading">BUILD CACHE <span class="local-dot"></span></div>
          <div class="cache-total"><strong id="cache-size">—</strong><span id="cache-limit">of 2 GiB</span></div><div class="meter"><div id="cache-meter"></div></div>
          <p id="cache-detail" class="section-description">Only Rpad-owned files are managed.</p>
          <div class="form-pair"><div><label for="cache-budget">Budget (MiB)</label><input id="cache-budget" type="number" min="64" max="102400" value="2048" required /></div><div><label for="cache-age">Keep (days)</label><input id="cache-age" type="number" min="1" max="365" value="14" required /></div></div>
          <button id="save-policy" class="text-button full-width">Apply limits & clean</button>
          <div class="cache-actions"><button id="clean" class="secondary">Clean unused</button><button id="purge" class="text-button">Clear all</button></div>
          <p id="cache-warning" class="fine-print">Least-recently-used builds are evicted automatically. Your saved pads are never removed.</p>
        </section>
        <div class="trust-note">Runs with your user permissions.<br>Only run code and crates you trust.</div>
      </aside>
    </section>
    <footer><span id="analyzer-status"><span class="local-dot"></span> Starting rust-analyzer</span><span id="cursor-position">Ln 1, Col 1</span><span>UTF-8</span><span>Rust 2021</span></footer>
  </main>
  <dialog id="confirm-dialog"><h2>Clear the build cache?</h2><p>All Rpad builds and downloaded crates will be removed. Saved scratchpads are kept. Crates will be downloaded and rebuilt when needed.</p><div class="dialog-actions"><button id="cancel-purge" class="secondary">Cancel</button><button id="confirm-purge" class="primary">Clear cache</button></div></dialog>
`;

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  const result = document.getElementById(id);
  if (!result) throw new Error(`Missing UI element: ${id}`);
  return result as T;
}

let library: Library = { pads: [initialPad()], cachePolicy: { maxBytes: 2 * 1024 ** 3, maxAgeDays: 14 } };
let currentId = library.pads[0].id;
let busy = false;
let maintenance = false;
let loading = true;
let changingModel = false;
let activeRunId = "";
let analysisPending = false;
let analyzerPaused = false;
let diagnostics: Diagnostic[] = [];
let saveTimer: ReturnType<typeof setTimeout>;
let analysisTimer: ReturnType<typeof setTimeout>;
let saveChain: Promise<void> = Promise.resolve();
const desktop = isTauri();
const models = new Map<string, monaco.editor.ITextModel>();
const viewStates = new Map<string, monaco.editor.ICodeEditorViewState | null>();

function currentPad(): Pad {
  const pad = library.pads.find((pad) => pad.id === currentId);
  if (!pad) throw new Error("The current scratchpad no longer exists.");
  return pad;
}

function showError(error: unknown): void {
  const notice = element("notice");
  notice.textContent = String(error);
  notice.hidden = false;
}

function languageError(error: unknown): void {
  element("analyzer-status").textContent = `rust-analyzer: ${String(error)}`;
  element("analyzer-status").title = String(error);
}

monaco.editor.defineTheme("rpad", {
  base: "vs-dark", inherit: true,
  rules: [
    { token: "keyword", foreground: "DCA5E8" },
    { token: "string", foreground: "ADD39B" },
    { token: "number", foreground: "EBC389" },
    { token: "comment", foreground: "708078" },
    { token: "type", foreground: "8ACCCB" },
  ],
  colors: {
    "editor.background": "#171c21", "editor.foreground": "#d8dfe5",
    "editorLineNumber.foreground": "#4c5864", "editorLineNumber.activeForeground": "#a7b3bd",
    "editor.lineHighlightBackground": "#1c232a", "editor.selectionBackground": "#334553",
    "editorCursor.foreground": "#edac76", "editorIndentGuide.background1": "#28313a",
  },
});

const editor = monaco.editor.create(element("editor"), {
  language: "rust", theme: "rpad", automaticLayout: true,
  fontFamily: "'Cascadia Code', 'JetBrains Mono', Consolas, monospace",
  fontSize: 14, lineHeight: 25, fontLigatures: true, minimap: { enabled: false },
  padding: { top: 24, bottom: 20 }, scrollBeyondLastLine: false,
  renderLineHighlight: "line", bracketPairColorization: { enabled: true },
  tabSize: 4, fixedOverflowWidgets: true,
  quickSuggestions: { other: "on", comments: "off", strings: "off" },
  quickSuggestionsDelay: 150,
  suggestOnTriggerCharacters: true,
  tabCompletion: "on",
  acceptSuggestionOnEnter: "smart",
  wordBasedSuggestions: "off",
});

installLanguage(monaco, currentPad, () => desktop && !busy && !maintenance && !loading, languageError);

function renderPads(): void {
  const list = element("pads");
  list.replaceChildren();
  for (const pad of library.pads) {
    const row = document.createElement("div");
    row.className = `pad-row${pad.id === currentId ? " selected" : ""}`;
    const button = document.createElement("button");
    button.className = "pad-select";
    const icon = document.createElement("span");
    icon.textContent = "rs";
    icon.className = "file-icon";
    const title = document.createElement("span");
    title.textContent = pad.title || "Untitled query";
    button.append(icon, title);
    button.onclick = () => selectPad(pad.id);
    const remove = document.createElement("button");
    remove.className = "remove-pad icon-button";
    remove.textContent = "×";
    remove.title = "Delete scratchpad";
    remove.setAttribute("aria-label", `Delete ${pad.title}`);
    remove.onclick = () => {
      if (busy || maintenance) return;
      if (!window.confirm(`Delete "${pad.title || "Untitled query"}"? This cannot be undone.`)) return;
      library.pads = library.pads.filter((item) => item.id !== pad.id);
      if (library.pads.length === 0) library.pads.push(initialPad());
      if (currentId === pad.id) selectPad(library.pads[0].id);
      models.get(pad.id)?.dispose();
      models.delete(pad.id);
      viewStates.delete(pad.id);
      renderPads();
      scheduleSave();
    };
    row.append(button, remove);
    list.append(row);
  }
}

function selectPad(id: string): void {
  if (busy || maintenance) return;
  if (editor.getModel()) viewStates.set(currentId, editor.saveViewState());
  currentId = id;
  const pad = currentPad();
  let model = models.get(id);
  if (!model) {
    model = monaco.editor.createModel(pad.code, "rust", monaco.Uri.parse(`inmemory://rpad/${encodeURIComponent(id)}.rs`));
    models.set(id, model);
  }
  changingModel = true;
  editor.setModel(model);
  editor.restoreViewState(viewStates.get(id) ?? null);
  changingModel = false;
  element<HTMLInputElement>("pad-title").value = pad.title;
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-mode]")) {
    const selected = button.dataset.mode === pad.mode;
    button.classList.toggle("active", selected);
    button.setAttribute("aria-pressed", String(selected));
  }
  element("mode-help").textContent = {
    expression: "The value of your expression is printed automatically.",
    statements: "Write statements. Use println! or dbg! to inspect values. The ? operator works.",
    program: "Full control. Write your own fn main().",
  }[pad.mode];
  diagnostics = [];
  renderProblems();
  renderPads();
  renderDependencies();
  scheduleAnalysis();
}

function renderDependencies(): void {
  const list = element("dependencies");
  list.replaceChildren();
  element("crate-count").textContent = String(currentPad().dependencies.length);
  for (const dependency of currentPad().dependencies) {
    const row = document.createElement("div");
    row.className = "dependency";
    const text = document.createElement("div");
    const name = document.createElement("strong");
    name.textContent = dependency.name;
    const version = document.createElement("small");
    version.textContent = `${dependency.version}${dependency.features.length ? ` · ${dependency.features.join(", ")}` : ""}${dependency.defaultFeatures ? "" : " · no defaults"}`;
    text.append(name, version);
    const remove = document.createElement("button");
    remove.textContent = "×";
    remove.className = "icon-button";
    remove.setAttribute("aria-label", `Remove ${dependency.name}`);
    remove.disabled = busy || maintenance;
    remove.onclick = () => {
      currentPad().dependencies = currentPad().dependencies.filter((item) => item.name !== dependency.name);
      renderDependencies();
      scheduleSave();
      scheduleAnalysis();
    };
    row.append(text, remove);
    list.append(row);
  }
}

function scheduleSave(): void {
  if (loading || !desktop) return;
  element("save-status").textContent = "Unsaved changes";
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { void save(); }, 500);
}

async function save(): Promise<boolean> {
  if (!desktop || loading) return false;
  clearTimeout(saveTimer);
  const snapshot = structuredClone(library);
  let succeeded = true;
  saveChain = saveChain.then(async () => {
    try {
      await invoke("save_library", { library: snapshot });
      if (JSON.stringify(snapshot) === JSON.stringify(library)) element("save-status").textContent = "Saved locally";
    } catch (error) {
      succeeded = false;
      element("save-status").textContent = "Save failed";
      showError(error);
    }
  });
  await saveChain;
  return succeeded;
}

function scheduleAnalysis(): void {
  analyzerPaused = false;
  clearTimeout(analysisTimer);
  analysisTimer = setTimeout(() => { void analyze(); }, 600);
}

async function analyze(): Promise<void> {
  if (!desktop || loading || busy || maintenance || analysisPending || analyzerPaused) return;
  analysisPending = true;
  const pad = structuredClone(currentPad());
  try {
    const result = await invoke<{ diagnostics: Diagnostic[]; prefixLines: number }>("analyze", { pad });
    if (JSON.stringify(currentPad()) === JSON.stringify(pad) && !busy && !maintenance) {
      diagnostics = result.diagnostics;
      const model = editor.getModel();
      if (model) applyDiagnostics(monaco, model, diagnostics, result.prefixLines);
      renderProblems();
      element("analyzer-status").textContent = "● rust-analyzer connected";
      element("analyzer-status").title = "Autocomplete while typing · Tab to accept · Ctrl+Space for suggestions · Hover for type information";
    }
  } catch (error) {
    languageError(error);
  } finally {
    analysisPending = false;
  }
}

function renderProblems(): void {
  const list = element("problems");
  list.replaceChildren();
  const prefix = prefixLines(currentPad().mode);
  const visible = diagnostics.filter((diagnostic) => diagnostic.range.start.line >= prefix);
  element("problem-count").textContent = String(visible.length);
  if (visible.length === 0) list.textContent = "No problems reported.";
  for (const diagnostic of visible) {
    const button = document.createElement("button");
    button.className = "diagnostic";
    button.textContent = `Line ${diagnostic.range.start.line - prefix + 1}: ${diagnostic.message}`;
    button.onclick = () => {
      editor.setPosition({ lineNumber: diagnostic.range.start.line - prefix + 1, column: diagnostic.range.start.character + 1 });
      editor.revealLineInCenter(diagnostic.range.start.line - prefix + 1);
      editor.focus();
    };
    list.append(button);
  }
}

function renderCache(stats: CacheStats): void {
  element("cache-size").textContent = formatBytes(stats.totalBytes);
  element("cache-limit").textContent = `of ${formatBytes(stats.maxBytes)}`;
  element("cache-meter").style.width = `${Math.min(100, stats.totalBytes / stats.maxBytes * 100)}%`;
  element("cache-detail").textContent = `${stats.environmentCount} environment${stats.environmentCount === 1 ? "" : "s"} · ${formatBytes(stats.downloadBytes)} downloads`;
  element("cache-detail").title = stats.path;
  element("cache-warning").textContent = stats.overBudget
    ? "The active environment exceeds your budget. It stays protected until you clean or close Rpad; increase the budget or clear the cache."
    : "Least-recently-used builds are evicted automatically. Your saved pads are never removed.";
  element("cache-warning").classList.toggle("warning", stats.overBudget);
}

async function refreshCache(): Promise<void> {
  if (!desktop || busy || maintenance) return;
  try { renderCache(await invoke<CacheStats>("cache_stats")); }
  catch (error) { showError(error); }
}

function setBusy(value: boolean): void {
  busy = value;
  const blocked = value || maintenance || loading;
  editor.updateOptions({ readOnly: blocked });
  for (const id of ["run", "prebuild", "add-crate", "new-pad", "clean", "purge", "save-policy", "pad-title"]) {
    const control = element<HTMLButtonElement | HTMLInputElement>(id);
    control.disabled = blocked || !desktop;
  }
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-mode], .pad-select, .remove-pad, .dependency button")) {
    button.disabled = blocked;
  }
  element<HTMLButtonElement>("stop").disabled = !value;
}

function appendOutput(event: OutputEvent): void {
  if (event.runId !== activeRunId) return;
  const output = element("output");
  if (output.querySelector(".empty-output")) output.replaceChildren();
  const span = document.createElement("span");
  span.className = `output-${event.stream}`;
  span.textContent = event.text;
  output.append(span);
  // Bound rendered output as well as native process buffers.
  while (output.childNodes.length > 1500) output.firstChild?.remove();
  output.scrollTop = output.scrollHeight;
}

async function run(prebuild = false): Promise<void> {
  if (!desktop || loading || busy || maintenance) return;
  setBusy(true);
  clearTimeout(analysisTimer);
  element("notice").hidden = true;
  element("output").replaceChildren();
  showResults(false);
  activeRunId = crypto.randomUUID();
  element("run-status").textContent = prebuild ? "Prebuilding…" : "Running…";
  try {
    if (!await save()) throw new Error("Save the pad successfully before running.");
    const result = await invoke<RunResult>("run_pad", { pad: structuredClone(currentPad()), runId: activeRunId, prebuild });
    element("run-status").textContent = `${result.cancelled ? "Stopped" : result.code === 0 ? prebuild ? "Dependencies ready" : "Completed" : `Failed (exit ${result.code ?? "signal"})`} · ${(result.elapsedMs / 1000).toFixed(2)}s`;
    renderCache(result.cache);
  } catch (error) {
    element("run-status").textContent = "Failed";
    showError(error);
  } finally {
    setBusy(false);
    scheduleAnalysis();
  }
}

function showResults(problems: boolean): void {
  element("output").hidden = problems;
  element("problems").hidden = !problems;
  element("output-tab").classList.toggle("active", !problems);
  element("problems-tab").classList.toggle("active", problems);
}

async function clean(clear: boolean): Promise<void> {
  if (!desktop || busy || maintenance) return;
  maintenance = true;
  analyzerPaused = true;
  clearTimeout(analysisTimer);
  setBusy(false);
  try { renderCache(await invoke<CacheStats>("clean_cache", { clear })); }
  catch (error) { showError(error); }
  finally {
    maintenance = false;
    setBusy(false);
    // Resume only on the next edit, so Clear all does not immediately recreate files.
    element("analyzer-status").textContent = "rust-analyzer paused · edit to reconnect";
  }
}

editor.onDidChangeModelContent(() => {
  if (changingModel || loading) return;
  currentPad().code = editor.getValue();
  scheduleSave();
  scheduleAnalysis();
});
editor.onDidChangeCursorPosition(({ position }) => {
  element("cursor-position").textContent = `Ln ${position.lineNumber}, Col ${position.column}`;
});
editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => { void run(); });
editor.addCommand(monaco.KeyCode.F5, () => { void run(); });
editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => { void save(); });

element<HTMLInputElement>("pad-title").oninput = (event) => {
  currentPad().title = (event.currentTarget as HTMLInputElement).value;
  renderPads();
  scheduleSave();
};
element("new-pad").onclick = () => {
  const pad = initialPad();
  library.pads.push(pad);
  selectPad(pad.id);
  scheduleSave();
  element("pad-title").focus();
};
for (const button of document.querySelectorAll<HTMLButtonElement>("[data-mode]")) {
  button.onclick = () => {
    currentPad().mode = button.dataset.mode as Mode;
    selectPad(currentId);
    scheduleSave();
  };
}
element("run").onclick = () => { void run(); };
element("prebuild").onclick = () => { void run(true); };
element("stop").onclick = () => {
  void invoke("stop_run").catch(showError);
};
element<HTMLFormElement>("crate-form").onsubmit = (event) => {
  event.preventDefault();
  if (loading || busy || maintenance || !desktop) return;
  const name = element<HTMLInputElement>("crate-name").value.trim();
  const version = element<HTMLInputElement>("crate-version").value.trim();
  if (currentPad().dependencies.some((dependency) => dependency.name.replaceAll("-", "_") === name.replaceAll("-", "_"))) {
    showError(`Crate ${name} is already added. Remove it first to change its version or features.`);
    return;
  }
  currentPad().dependencies.push({
    name, version,
    features: element<HTMLInputElement>("crate-features").value.split(",").map((feature) => feature.trim()).filter(Boolean),
    defaultFeatures: element<HTMLInputElement>("default-features").checked,
  });
  renderDependencies();
  scheduleSave();
  void run(true);
};
element("clear-output").onclick = () => element("output").replaceChildren();
element("copy-output").onclick = () => { void navigator.clipboard.writeText(element("output").textContent ?? "").catch(showError); };
element("output-tab").onclick = () => showResults(false);
element("problems-tab").onclick = () => showResults(true);
element("clean").onclick = () => { void clean(false); };
element("purge").onclick = () => element<HTMLDialogElement>("confirm-dialog").showModal();
element("cancel-purge").onclick = () => element<HTMLDialogElement>("confirm-dialog").close();
element("confirm-purge").onclick = () => {
  element<HTMLDialogElement>("confirm-dialog").close();
  void clean(true);
};
element("save-policy").onclick = () => {
  void (async () => {
    const budget = element<HTMLInputElement>("cache-budget");
    const age = element<HTMLInputElement>("cache-age");
    if (!budget.reportValidity() || !age.reportValidity()) return;
    library.cachePolicy = { maxBytes: Number(budget.value) * 1024 ** 2, maxAgeDays: Number(age.value) };
    if (await save()) await clean(false);
  })().catch(showError);
};
window.addEventListener("keydown", (event) => {
  if (event.key === "F5" || ((event.ctrlKey || event.metaKey) && event.key === "Enter")) {
    event.preventDefault();
    void run();
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
    event.preventDefault();
    void save();
  }
});
window.addEventListener("beforeunload", (event) => {
  if (desktop && element("save-status").textContent !== "Saved locally") {
    event.preventDefault();
  }
});

async function start(): Promise<void> {
  try {
    if (desktop) {
      await listen<OutputEvent>("rpad-output", ({ payload }) => appendOutput(payload));
      library = await invoke<Library>("load_library");
      if (library.pads.length === 0) library.pads.push(initialPad());
      let closing = false;
      await getCurrentWindow().onCloseRequested(async (event) => {
        if (closing) {
          event.preventDefault();
          return;
        }
        closing = true;
        maintenance = true;
        analyzerPaused = true;
        clearTimeout(analysisTimer);
        setBusy(busy);
        try {
          if (!await save()) throw new Error("Cannot close until your scratchpad is saved.");
          await invoke("stop_run");
          await invoke("clean_cache", { clear: false });
        } catch (error) {
          event.preventDefault();
          closing = false;
          maintenance = false;
          setBusy(busy);
          scheduleAnalysis();
          showError(error);
        }
      });
    } else {
      showError("Browser preview only. Run `npm run tauri dev` for Rust execution, crate management, saved pads, and rust-analyzer.");
      element("save-status").textContent = "Preview · not saved";
      element("analyzer-status").textContent = "Desktop backend required";
    }
    currentId = library.pads[0].id;
    loading = false;
    selectPad(currentId);
    element<HTMLInputElement>("cache-budget").value = String(library.cachePolicy.maxBytes / 1024 ** 2);
    element<HTMLInputElement>("cache-age").value = String(library.cachePolicy.maxAgeDays);
    setBusy(false);
    await refreshCache();
    if (desktop) {
      await analyze();
      setInterval(() => { void analyze(); }, 2000);
      setInterval(() => { void refreshCache(); }, 30000);
    }
  } catch (error) {
    showError(error);
    element("save-status").textContent = "Library unavailable";
    editor.updateOptions({ readOnly: true });
    for (const button of document.querySelectorAll<HTMLButtonElement>("button")) button.disabled = true;
  }
}

setBusy(false);
void start();
