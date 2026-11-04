import type * as Monaco from "monaco-editor/editor/editor.api";
import type {
  CompletionItem, CompletionList, Diagnostic, Hover, MarkedString, Range,
} from "vscode-languageserver-types";
import { invoke } from "@tauri-apps/api/core";
import { prefixLines, type Pad } from "./types";

export function mapRange(range: Range, prefix: number, lineCount: number): Monaco.IRange | undefined {
  if (range.start.line < prefix || range.end.line >= prefix + lineCount) return undefined;
  return {
    startLineNumber: range.start.line - prefix + 1,
    startColumn: range.start.character + 1,
    endLineNumber: range.end.line - prefix + 1,
    endColumn: range.end.character + 1,
  };
}

function markdown(value: string | MarkedString | { kind: string; value: string }): string {
  if (typeof value === "string") return value;
  if ("language" in value) return `\`\`\`${value.language}\n${value.value}\n\`\`\``;
  return value.value;
}

export function installLanguage(
  monaco: typeof Monaco,
  getPad: () => Pad,
  isAvailable: () => boolean,
  report: (error: unknown) => void,
): void {
  const kinds: Record<number, Monaco.languages.CompletionItemKind> = {
    2: monaco.languages.CompletionItemKind.Method,
    3: monaco.languages.CompletionItemKind.Function,
    4: monaco.languages.CompletionItemKind.Constructor,
    5: monaco.languages.CompletionItemKind.Field,
    6: monaco.languages.CompletionItemKind.Variable,
    7: monaco.languages.CompletionItemKind.Class,
    8: monaco.languages.CompletionItemKind.Interface,
    9: monaco.languages.CompletionItemKind.Module,
    10: monaco.languages.CompletionItemKind.Property,
    13: monaco.languages.CompletionItemKind.Enum,
    14: monaco.languages.CompletionItemKind.Keyword,
    15: monaco.languages.CompletionItemKind.Snippet,
    20: monaco.languages.CompletionItemKind.EnumMember,
    21: monaco.languages.CompletionItemKind.Constant,
    22: monaco.languages.CompletionItemKind.Struct,
    25: monaco.languages.CompletionItemKind.TypeParameter,
  };
  monaco.languages.registerCompletionItemProvider("rust", {
    triggerCharacters: [".", ":"],
    async provideCompletionItems(model, position, _context, token) {
      if (!isAvailable()) return { suggestions: [] };
      const pad = structuredClone(getPad());
      const lineCount = model.getLineCount();
      const word = model.getWordUntilPosition(position);
      const fallback = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn);
      try {
        const response = await invoke<CompletionItem[] | CompletionList | null>("language_request", {
          pad, method: "textDocument/completion",
          line: position.lineNumber - 1, character: position.column - 1,
        });
        const current = getPad();
        // Monaco filters in-flight results as the user keeps typing the same word.
        if (token.isCancellationRequested || model.isDisposed() || current.id !== pad.id
          || current.mode !== pad.mode || JSON.stringify(current.dependencies) !== JSON.stringify(pad.dependencies)) {
          return { suggestions: [] };
        }
        const items = Array.isArray(response) ? response : response?.items ?? [];
        return {
          incomplete: !Array.isArray(response) && (response?.isIncomplete ?? false),
          suggestions: items.map((item): Monaco.languages.CompletionItem => {
            const edit = item.textEdit;
            const editRange = edit && ("range" in edit ? edit.range : edit.replace);
            return {
              label: item.label,
              kind: kinds[item.kind ?? 1] ?? monaco.languages.CompletionItemKind.Text,
              detail: item.detail,
              documentation: item.documentation ? { value: markdown(item.documentation), isTrusted: false, supportHtml: false } : undefined,
              insertText: edit?.newText ?? item.insertText ?? item.label,
              insertTextRules: item.insertTextFormat === 2 ? monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet : undefined,
              range: editRange ? mapRange(editRange, prefixLines(pad.mode), lineCount) ?? fallback : fallback,
              sortText: item.sortText,
              filterText: item.filterText,
              preselect: item.preselect,
              additionalTextEdits: item.additionalTextEdits?.flatMap((edit) => {
                const range = mapRange(edit.range, prefixLines(pad.mode), lineCount);
                return range ? [{ range, text: edit.newText }] : [];
              }),
            };
          }),
        };
      } catch (error) {
        if (!token.isCancellationRequested) report(error);
        return { suggestions: [] };
      }
    },
  });
  monaco.languages.registerHoverProvider("rust", {
    async provideHover(model, position, token) {
      if (!isAvailable()) return null;
      const pad = structuredClone(getPad());
      const version = model.getVersionId();
      try {
        const hover = await invoke<Hover | null>("language_request", {
          pad, method: "textDocument/hover", line: position.lineNumber - 1, character: position.column - 1,
        });
        if (!hover || token.isCancellationRequested || model.isDisposed() || model.getVersionId() !== version || JSON.stringify(getPad()) !== JSON.stringify(pad)) return null;
        const contents = Array.isArray(hover.contents) ? hover.contents : [hover.contents];
        return {
          range: hover.range ? mapRange(hover.range, prefixLines(pad.mode), model.getLineCount()) : undefined,
          contents: contents.map((value) => ({ value: markdown(value), isTrusted: false, supportHtml: false })),
        };
      } catch (error) {
        if (!token.isCancellationRequested) report(error);
        return null;
      }
    },
  });
}

export function applyDiagnostics(
  monaco: typeof Monaco, model: Monaco.editor.ITextModel, diagnostics: Diagnostic[], prefix: number,
): void {
  const severity: Record<number, Monaco.MarkerSeverity> = {
    1: monaco.MarkerSeverity.Error,
    2: monaco.MarkerSeverity.Warning,
    3: monaco.MarkerSeverity.Info,
    4: monaco.MarkerSeverity.Hint,
  };
  monaco.editor.setModelMarkers(model, "rust-analyzer", diagnostics.flatMap((diagnostic) => {
    const range = mapRange(diagnostic.range, prefix, model.getLineCount());
    return range ? [{
      ...range,
      severity: severity[diagnostic.severity ?? 1] ?? monaco.MarkerSeverity.Error,
      message: markdown(diagnostic.message),
      source: "rust-analyzer",
      code: diagnostic.code?.toString(),
    }] : [];
  }));
}
