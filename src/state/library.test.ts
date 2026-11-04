import { describe, expect, it, vi } from "vitest";
import { LibraryStore } from "./library";

describe("library state and persistence", () => {
  it("keeps a valid current document when the last pad is removed", () => {
    const store = new LibraryStore(vi.fn(), vi.fn());
    const previous = store.current.id;
    store.remove(previous);
    expect(store.value.pads).toHaveLength(1);
    expect(store.current.id).not.toBe(previous);
    expect(store.currentId).toBe(store.current.id);
  });

  it("serializes immutable snapshots and keeps newer edits dirty", async () => {
    let finish!: () => void;
    const persist = vi.fn().mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; })).mockResolvedValue(undefined);
    const store = new LibraryStore(persist, vi.fn());
    store.current.title = "First";
    store.changed();
    const first = store.save();
    await Promise.resolve();
    store.current.title = "Second";
    store.changed();
    const second = store.save();
    expect(persist).toHaveBeenCalledTimes(1);
    expect(persist.mock.calls[0][0].pads[0].title).toBe("First");
    expect(store.dirty).toBe(true);
    finish();
    expect(await first).toBe(true);
    expect(await second).toBe(true);
    expect(persist.mock.calls[1][0].pads[0].title).toBe("Second");
    expect(store.dirty).toBe(false);
  });

  it("reports failed writes, retains dirty state, and permits retry", async () => {
    const error = new Error("Disk full");
    const persist = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(undefined);
    const report = vi.fn();
    const store = new LibraryStore(persist, report);
    store.changed();
    expect(await store.save()).toBe(false);
    expect(report).toHaveBeenCalledWith(error);
    expect(store.dirty).toBe(true);
    expect(await store.save()).toBe(true);
    expect(store.dirty).toBe(false);
  });

  it("does not mark edits made during an in-flight save as persisted", async () => {
    let finish!: () => void;
    const store = new LibraryStore(() => new Promise<void>((resolve) => { finish = resolve; }), vi.fn());
    store.changed();
    const saving = store.save();
    await Promise.resolve();
    store.changed();
    finish();
    await saving;
    expect(store.dirty).toBe(true);
    const flush = store.save();
    await Promise.resolve();
    finish();
    await flush;
  });
});
