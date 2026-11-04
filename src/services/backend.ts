import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { CompletionItem, CompletionList, Diagnostic, Hover } from "vscode-languageserver-types";
import type { CacheStats, Library, OutputEvent, Pad, RunResult } from "../types";

export interface LanguageService {
  complete(pad: Pad, line: number, character: number): Promise<CompletionItem[] | CompletionList | null>;
  hover(pad: Pad, line: number, character: number): Promise<Hover | null>;
}

export const backend = {
  available: isTauri(),
  load: () => invoke<Library>("load_library"),
  save: (library: Library) => invoke<void>("save_library", { library }),
  run: (pad: Pad, runId: string, prebuild: boolean) => invoke<RunResult>("run_pad", { pad, runId, prebuild }),
  stop: () => invoke<void>("stop_run"),
  analyze: (pad: Pad) => invoke<{ diagnostics: Diagnostic[]; prefixLines: number }>("analyze", { pad }),
  complete: (pad: Pad, line: number, character: number) =>
    invoke<CompletionItem[] | CompletionList | null>("language_request", {
      pad, method: "textDocument/completion", line, character,
    }),
  hover: (pad: Pad, line: number, character: number) =>
    invoke<Hover | null>("language_request", { pad, method: "textDocument/hover", line, character }),
  cache: () => invoke<CacheStats>("cache_stats"),
  clean: (clear: boolean) => invoke<CacheStats>("clean_cache", { clear }),
  onOutput: (receive: (event: OutputEvent) => void) =>
    listen<OutputEvent>("rpad-output", ({ payload }) => receive(payload)),
  onClose: (close: (prevent: () => void) => Promise<void>) =>
    getCurrentWindow().onCloseRequested((event) => close(() => event.preventDefault())),
};
