import { RustEditor } from "./editor/editor";
import { backend } from "./services/backend";
import { LibraryStore } from "./state/library";
import { prefixLines, type CachePolicy, type Dependency, type Mode } from "./types";
import { element } from "./ui/dom";
import { installLayout } from "./ui/layout";
import { LibraryView } from "./ui/library";
import { ResultsView } from "./ui/results";
import { analyzerStatus, mountShell, showError } from "./ui/shell";
import { ToolsView } from "./ui/tools";

export class ScratchpadApp {
  private readonly store = new LibraryStore(backend.save, showError);
  private readonly editor: RustEditor;
  private readonly library: LibraryView;
  private readonly results: ResultsView;
  private readonly tools: ToolsView;
  private loading = true;
  private busy = false;
  private maintenance = false;
  private closing = false;
  private analysisPending = false;
  private analyzerPaused = false;
  private analysisTimer?: ReturnType<typeof setTimeout>;
  private activeRunId = "";

  constructor() {
    mountShell();
    installLayout();
    this.library = new LibraryView({
      select: (id) => this.select(id),
      add: () => {
        if (this.blocked) return;
        const pad = this.store.add();
        this.select(pad.id);
        this.changed();
        element<HTMLInputElement>("pad-title").select();
      },
      remove: (id) => this.remove(id),
      rename: (title) => { this.store.current.title = title; this.changed(); },
    });
    this.results = new ResultsView((line, column) => this.editor.reveal(line, column), showError);
    this.tools = new ToolsView({
      add: (dependency) => this.addDependency(dependency),
      remove: (name) => {
        if (this.blocked) return;
        this.store.current.dependencies = this.store.current.dependencies.filter((item) => item.name !== name);
        this.tools.dependencies(this.store.current.dependencies);
        this.changed();
        this.scheduleAnalysis();
      },
      policy: (policy) => { void this.applyPolicy(policy); },
      clean: (all) => { void this.clean(all); },
    });
    this.editor = new RustEditor(element("editor"), backend, {
      getPad: () => this.store.current,
      available: () => backend.available && !this.blocked,
      error: (error) => analyzerStatus(`rust-analyzer: ${String(error)}`),
      change: (code) => {
        if (this.loading) return;
        this.store.current.code = code;
        this.changed();
        this.scheduleAnalysis();
      },
      cursor: (line, column) => { element("cursor-position").textContent = `Ln ${line}, Col ${column}`; },
      run: () => { void this.run(); },
      save: () => this.save(),
    });
    element("run").onclick = () => { void this.run(); };
    element("stop").onclick = () => { void backend.stop().catch(showError); };
    element<HTMLSelectElement>("query-mode").onchange = (event) => {
      if (this.blocked) return;
      const mode = (event.currentTarget as HTMLSelectElement).value;
      if (mode !== "expression" && mode !== "statements" && mode !== "program") throw new Error(`Unknown query mode: ${mode}`);
      this.store.current.mode = mode;
      this.select(this.store.currentId);
      this.changed();
    };
    window.addEventListener("keydown", (event) => this.keydown(event));
    window.addEventListener("beforeunload", (event) => {
      if (backend.available && this.store.dirty) event.preventDefault();
    });
    this.renderPad();
    this.updateControls();
  }

  private get blocked(): boolean { return this.loading || this.busy || this.maintenance || this.closing; }
  private changed(): void { if (backend.available && !this.loading) this.store.changed(); }

  private select(id: string): void {
    if (this.blocked) return;
    this.store.currentId = id;
    this.renderPad();
    this.scheduleAnalysis();
  }

  private renderPad(): void {
    const pad = this.store.current;
    this.editor.select(pad);
    this.editor.diagnostics([], prefixLines(pad.mode));
    this.library.render(this.store.value.pads, pad.id);
    this.results.select(pad.id);
    this.results.diagnostics([], prefixLines(pad.mode));
    this.tools.dependencies(pad.dependencies);
    const mode = element<HTMLSelectElement>("query-mode");
    mode.value = pad.mode;
    const help: Record<Mode, string> = {
      expression: "Print the final value using Debug.",
      statements: "Statements with println! or dbg!; the ? operator is supported.",
      program: "A complete Rust program with fn main().",
    };
    mode.title = help[pad.mode];
  }

  private remove(id: string): void {
    if (this.blocked) return;
    const pad = this.store.value.pads.find((item) => item.id === id);
    if (!pad) throw new Error("Cannot delete a missing scratchpad.");
    if (!window.confirm(`Delete "${pad.title || "Untitled query"}"? This cannot be undone.`)) return;
    this.store.remove(id);
    this.renderPad();
    this.editor.remove(id);
    this.results.remove(id);
    this.changed();
    this.scheduleAnalysis();
  }

  private updateControls(): void {
    this.editor.readOnly(this.blocked);
    this.library.setDisabled(this.blocked);
    this.tools.setDisabled(this.blocked || !backend.available);
    element<HTMLButtonElement>("run").disabled = this.blocked || !backend.available;
    element<HTMLButtonElement>("stop").disabled = !this.busy || this.closing;
    element<HTMLSelectElement>("query-mode").disabled = this.blocked;
    if (!backend.available) element("run").title = "Rust execution requires the desktop app.";
  }

  private scheduleAnalysis(): void {
    if (this.maintenance || this.closing) return;
    this.analyzerPaused = false;
    clearTimeout(this.analysisTimer);
    this.analysisTimer = setTimeout(() => { void this.analyze(); }, 600);
  }

  private async analyze(): Promise<void> {
    if (!backend.available || this.blocked || this.analysisPending || this.analyzerPaused) return;
    this.analysisPending = true;
    const pad = structuredClone(this.store.current);
    try {
      const analysis = await backend.analyze(pad);
      if (JSON.stringify(this.store.current) === JSON.stringify(pad) && !this.blocked && !this.analyzerPaused) {
        this.editor.diagnostics(analysis.diagnostics, analysis.prefixLines);
        this.results.diagnostics(analysis.diagnostics, analysis.prefixLines);
        analyzerStatus("rust-analyzer connected", "Autocomplete while typing / Tab to accept / Ctrl+Space for suggestions / Hover for type information");
      }
    } catch (error) {
      if (!this.maintenance && !this.closing) analyzerStatus(`rust-analyzer: ${String(error)}`);
    } finally {
      this.analysisPending = false;
    }
  }

  private async refreshCache(): Promise<void> {
    if (!backend.available || this.blocked) return;
    try { this.tools.cache(await backend.cache()); }
    catch (error) { showError(error); }
  }

  private async run(prebuild = false): Promise<void> {
    if (!backend.available || this.blocked) return;
    this.busy = true;
    this.updateControls();
    clearTimeout(this.analysisTimer);
    element("notice").hidden = true;
    this.activeRunId = crypto.randomUUID();
    this.results.start(prebuild ? "Prebuilding..." : "Running...");
    try {
      if (!await this.store.save()) throw new Error("Save the pad successfully before running.");
      const result = await backend.run(structuredClone(this.store.current), this.activeRunId, prebuild);
      const status = result.cancelled ? "Stopped" : result.code === 0 ? prebuild ? "Dependencies ready" : "Completed" : `Failed (exit ${result.code ?? "signal"})`;
      this.results.finish(`${status} / ${(result.elapsedMs / 1000).toFixed(2)}s`, !prebuild && !result.cancelled && result.code === 0);
      this.tools.cache(result.cache);
    } catch (error) {
      this.results.finish("Failed", false);
      showError(error);
    } finally {
      this.busy = false;
      this.updateControls();
      this.scheduleAnalysis();
    }
  }

  private addDependency(dependency: Dependency): void {
    if (!backend.available || this.blocked) return;
    const dependencies = this.store.current.dependencies;
    if (dependencies.some((item) => item.name.replaceAll("-", "_") === dependency.name.replaceAll("-", "_"))) {
      showError(`Crate ${dependency.name} is already added. Remove it first to change its version or features.`);
      return;
    }
    dependencies.push(dependency);
    this.tools.dependencies(dependencies);
    this.changed();
    void this.run(true);
  }

  private async applyPolicy(policy: CachePolicy): Promise<void> {
    if (!backend.available || this.blocked) return;
    this.store.value.cachePolicy = policy;
    this.changed();
    if (await this.store.save()) await this.clean(false);
  }

  private async clean(clear: boolean): Promise<void> {
    if (!backend.available || this.blocked) return;
    this.maintenance = true;
    this.analyzerPaused = true;
    clearTimeout(this.analysisTimer);
    this.updateControls();
    try { this.tools.cache(await backend.clean(clear)); }
    catch (error) { showError(error); }
    finally {
      this.maintenance = false;
      this.updateControls();
      analyzerStatus("rust-analyzer paused / edit to reconnect");
    }
  }

  private save(): void {
    if (backend.available && !this.loading) void this.store.save();
    else if (!backend.available) showError("Saving requires the desktop app.");
  }

  private keydown(event: KeyboardEvent): void {
    if (event.defaultPrevented) return;
    const command = event.ctrlKey || event.metaKey;
    if (event.key === "F5" || (command && event.key === "Enter")) {
      event.preventDefault();
      void this.run();
    } else if (command && event.key.toLowerCase() === "s") {
      event.preventDefault();
      this.save();
    } else if (command && event.key.toLowerCase() === "n") {
      event.preventDefault();
      element("new-pad").click();
    } else if (command && event.key.toLowerCase() === "b") {
      event.preventDefault();
      element("toggle-library").click();
    } else if (command && event.key.toLowerCase() === "p") {
      event.preventDefault();
      if (element("app").classList.contains("library-hidden")) element("toggle-library").click();
      element("filter-pads").focus();
    }
  }

  async start(): Promise<void> {
    try {
      if (backend.available) {
        await backend.onOutput((event) => { if (event.runId === this.activeRunId) this.results.append(event); });
        this.store.load(await backend.load());
        await backend.onClose(async (prevent) => {
          if (this.closing) { prevent(); return; }
          this.closing = true;
          this.analyzerPaused = true;
          clearTimeout(this.analysisTimer);
          this.updateControls();
          try {
            if (!await this.store.save()) throw new Error("Cannot close until your scratchpad is saved.");
            await backend.stop();
            await backend.clean(false);
          } catch (error) {
            prevent();
            this.closing = false;
            this.updateControls();
            this.scheduleAnalysis();
            showError(error);
          }
        });
      } else {
        analyzerStatus("Browser preview / desktop app required to run and save");
      }
      this.loading = false;
      this.renderPad();
      this.tools.policy(this.store.value.cachePolicy);
      this.updateControls();
      await this.refreshCache();
      if (backend.available) {
        await this.analyze();
        setInterval(() => { void this.analyze(); }, 2000);
        setInterval(() => { void this.refreshCache(); }, 30000);
      }
    } catch (error) {
      this.loading = true;
      this.updateControls();
      showError(error);
    }
  }
}
