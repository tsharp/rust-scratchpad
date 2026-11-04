import { element } from "./dom";
import { resultsMarkup } from "./results";
import { toolsMarkup } from "./tools";

export function mountShell(): void {
  element("app").innerHTML = `
    <aside class="library">
      <header class="section-heading"><span>Queries</span><button id="new-pad" class="icon-button" title="New scratchpad (Ctrl+N)" aria-label="New scratchpad">+</button></header>
      <input id="filter-pads" type="search" placeholder="Filter queries" aria-label="Filter scratchpads" autocomplete="off" />
      <nav id="pads" aria-label="Saved scratchpads"></nav>
    </aside>
    <main>
      <div class="document-strip"><nav id="query-tabs" aria-label="Open scratchpads"></nav></div>
      <header class="toolbar">
        <button id="toggle-library" class="icon-button" title="Toggle queries (Ctrl+B)" aria-label="Toggle queries" aria-expanded="true" aria-controls="pads">
          <svg viewBox="0 0 20 20" aria-hidden="true"><rect x="2.5" y="3.5" width="15" height="13" rx="1"/><path d="M7 4v12"/></svg>
        </button>
        <span class="toolbar-divider"></span>
        <button id="run" class="run-button" title="Run (Ctrl+Enter or F5)"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m5 3 8 5-8 5z"/></svg>Run</button>
        <button id="stop" class="icon-button" title="Stop execution" aria-label="Stop execution" disabled><svg viewBox="0 0 16 16" aria-hidden="true"><rect x="4" y="4" width="8" height="8" rx=".5"/></svg></button>
        <span class="toolbar-divider"></span>
        <label class="sr-only" for="query-mode">Query mode</label>
        <select id="query-mode"><option value="expression">Expression</option><option value="statements">Statements</option><option value="program">Program</option></select>
        <span class="toolbar-space"></span>
        <button id="toggle-crates" aria-expanded="false" aria-controls="tools">Crates <span id="crate-count" class="count">0</span></button>
        <button id="toggle-cache" aria-expanded="false" aria-controls="tools">Cache</button>
      </header>
      <div id="notice" role="alert" hidden><span id="notice-text"></span><button id="dismiss-notice" class="icon-button" aria-label="Dismiss error">&times;</button></div>
      <section class="workbench">
        <div class="code-and-results">
          <div id="editor" aria-label="Rust source editor"></div>
          <div id="results-splitter" role="separator" aria-label="Resize editor and results" aria-orientation="horizontal" aria-valuemin="25" aria-valuemax="80" aria-valuenow="60" tabindex="0"></div>
          ${resultsMarkup}
        </div>
        ${toolsMarkup}
      </section>
      <footer><span id="analyzer-status">Starting rust-analyzer</span><span id="cursor-position">Ln 1, Col 1</span><span>Rust</span><span>UTF-8</span></footer>
    </main>
    <dialog id="confirm-dialog"><h2>Clear the build cache?</h2><p>Remove downloaded crates and compiled builds. Saved scratchpads are kept.</p><div class="dialog-actions"><button id="cancel-purge">Cancel</button><button id="confirm-purge" class="primary">Clear cache</button></div></dialog>
  `;
}

export function showError(error: unknown): void {
  element("notice-text").textContent = String(error);
  element("notice").hidden = false;
}

export function analyzerStatus(message: string, detail = message): void {
  element("analyzer-status").textContent = message;
  element("analyzer-status").title = detail;
}
