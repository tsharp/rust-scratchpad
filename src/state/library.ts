import { initialPad, type Library, type Pad } from "../types";

export class LibraryStore {
  value: Library = { pads: [initialPad()], cachePolicy: { maxBytes: 2 * 1024 ** 3, maxAgeDays: 14 } };
  currentId = this.value.pads[0].id;
  dirty = false;
  private revision = 0;
  private saveTimer?: ReturnType<typeof setTimeout>;
  private saveChain: Promise<void> = Promise.resolve();
  private readonly persist: (library: Library) => Promise<void>;
  private readonly report: (error: unknown) => void;

  constructor(persist: (library: Library) => Promise<void>, report: (error: unknown) => void) {
    this.persist = persist;
    this.report = report;
  }

  get current(): Pad {
    const pad = this.value.pads.find((item) => item.id === this.currentId);
    if (!pad) throw new Error("The current scratchpad no longer exists.");
    return pad;
  }

  load(library: Library): void {
    this.value = library;
    if (this.value.pads.length === 0) this.value.pads.push(initialPad());
    this.currentId = this.value.pads[0].id;
  }

  add(): Pad {
    const pad = initialPad();
    this.value.pads.push(pad);
    return pad;
  }

  remove(id: string): void {
    this.value.pads = this.value.pads.filter((pad) => pad.id !== id);
    if (this.value.pads.length === 0) this.value.pads.push(initialPad());
    if (!this.value.pads.some((pad) => pad.id === this.currentId)) this.currentId = this.value.pads[0].id;
  }

  changed(): void {
    this.dirty = true;
    this.revision++;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => { void this.save(); }, 500);
  }

  async save(): Promise<boolean> {
    clearTimeout(this.saveTimer);
    const snapshot = structuredClone(this.value);
    const revision = this.revision;
    let succeeded = true;
    this.saveChain = this.saveChain.then(async () => {
      try {
        await this.persist(snapshot);
        if (this.revision === revision) this.dirty = false;
      } catch (error) {
        succeeded = false;
        this.dirty = true;
        this.report(error);
      }
    });
    await this.saveChain;
    return succeeded;
  }
}
