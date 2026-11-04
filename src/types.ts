export type Mode = "expression" | "statements" | "program";

export interface Dependency {
  name: string;
  version: string;
  features: string[];
  defaultFeatures: boolean;
}

export interface Pad {
  id: string;
  title: string;
  mode: Mode;
  code: string;
  dependencies: Dependency[];
}

export interface CachePolicy {
  maxBytes: number;
  maxAgeDays: number;
}

export interface Library {
  pads: Pad[];
  cachePolicy: CachePolicy;
}

export interface CacheStats {
  totalBytes: number;
  environmentCount: number;
  downloadBytes: number;
  maxBytes: number;
  overBudget: boolean;
  path: string;
}

export interface RunResult {
  code: number | null;
  cancelled: boolean;
  elapsedMs: number;
  environment: string;
  cache: CacheStats;
}

export interface OutputEvent {
  runId: string;
  stream: string;
  text: string;
}

export const initialPad = (): Pad => ({
  id: crypto.randomUUID(),
  title: "Untitled query",
  mode: "expression",
  code: "(1..=10).filter(|n| n % 2 == 0).collect::<Vec<_>>()",
  dependencies: [],
});

export const prefixLines = (mode: Mode): number =>
  mode === "expression" ? 2 : mode === "statements" ? 1 : 0;

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}
