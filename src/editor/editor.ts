import * as monaco from "monaco-editor/editor/editor.api";
import "monaco-editor/languages/definitions/rust/register";
import "monaco-editor/editor/contrib/suggest/browser/suggestController";
import "monaco-editor/editor/contrib/hover/browser/hoverContribution";
import "monaco-editor/editor/contrib/find/browser/findController";
import "monaco-editor/editor/contrib/bracketMatching/browser/bracketMatching";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";
import type { Diagnostic } from "vscode-languageserver-types";
import type { LanguageService } from "../services/backend";
import type { Pad } from "../types";
import { applyDiagnostics, installLanguage } from "./language";

self.MonacoEnvironment = { getWorker: () => new EditorWorker() };

export class RustEditor {
  private readonly editor: monaco.editor.IStandaloneCodeEditor;
  private readonly models = new Map<string, monaco.editor.ITextModel>();
  private readonly views = new Map<string, monaco.editor.ICodeEditorViewState | null>();
  private currentId = "";
  private switching = false;

  constructor(host: HTMLElement, language: LanguageService, callbacks: {
    getPad: () => Pad;
    available: () => boolean;
    error: (error: unknown) => void;
    change: (code: string) => void;
    cursor: (line: number, column: number) => void;
    run: () => void;
    save: () => void;
  }) {
    monaco.editor.defineTheme("rpad", {
      base: "vs-dark", inherit: true,
      rules: [
        { token: "keyword", foreground: "C49BD6" },
        { token: "string", foreground: "B3CF9A" },
        { token: "number", foreground: "D8BE8A" },
        { token: "comment", foreground: "7F8A7B" },
        { token: "type", foreground: "80C6C4" },
      ],
      colors: {
        "editor.background": "#1b1d21", "editor.foreground": "#d8dce2",
        "editorLineNumber.foreground": "#606773", "editorLineNumber.activeForeground": "#c0c7d1",
        "editor.lineHighlightBackground": "#22252a", "editor.selectionBackground": "#304d69",
        "editorCursor.foreground": "#9ccfff", "editorIndentGuide.background1": "#30343c",
      },
    });
    this.editor = monaco.editor.create(host, {
      language: "rust", theme: "rpad", automaticLayout: true,
      fontFamily: "'Cascadia Code', 'JetBrains Mono', Consolas, monospace",
      fontSize: 14, lineHeight: 23, fontLigatures: true, minimap: { enabled: false },
      padding: { top: 14, bottom: 12 }, scrollBeyondLastLine: false,
      renderLineHighlight: "line", bracketPairColorization: { enabled: true },
      tabSize: 4, fixedOverflowWidgets: true,
      quickSuggestions: { other: "on", comments: "off", strings: "off" },
      quickSuggestionsDelay: 150, suggestOnTriggerCharacters: true, tabCompletion: "on",
      acceptSuggestionOnEnter: "smart", wordBasedSuggestions: "off",
    });
    installLanguage(monaco, language, callbacks.getPad, callbacks.available, callbacks.error);
    this.editor.onDidChangeModelContent(() => {
      if (!this.switching) callbacks.change(this.editor.getValue());
    });
    this.editor.onDidChangeCursorPosition(({ position }) => callbacks.cursor(position.lineNumber, position.column));
    this.editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, callbacks.run);
    this.editor.addCommand(monaco.KeyCode.F5, callbacks.run);
    this.editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, callbacks.save);
  }

  select(pad: Pad): void {
    if (this.editor.getModel()) this.views.set(this.currentId, this.editor.saveViewState());
    let model = this.models.get(pad.id);
    if (!model) {
      model = monaco.editor.createModel(pad.code, "rust", monaco.Uri.parse(`inmemory://rpad/${encodeURIComponent(pad.id)}.rs`));
      this.models.set(pad.id, model);
    }
    this.currentId = pad.id;
    this.switching = true;
    this.editor.setModel(model);
    this.editor.restoreViewState(this.views.get(pad.id) ?? null);
    this.switching = false;
    this.editor.focus();
  }

  remove(id: string): void {
    this.models.get(id)?.dispose();
    this.models.delete(id);
    this.views.delete(id);
  }

  readOnly(value: boolean): void { this.editor.updateOptions({ readOnly: value }); }

  diagnostics(items: Diagnostic[], prefix: number): void {
    const model = this.editor.getModel();
    if (model) applyDiagnostics(monaco, model, items, prefix);
  }

  reveal(line: number, column: number): void {
    this.editor.setPosition({ lineNumber: line, column });
    this.editor.revealLineInCenter(line);
    this.editor.focus();
  }
}
