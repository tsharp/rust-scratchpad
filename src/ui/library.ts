import type { Pad } from "../types";
import { element } from "./dom";

export class LibraryView {
  private pads: Pad[] = [];
  private currentId = "";
  private disabled = false;
  private readonly callbacks: {
    select: (id: string) => void; remove: (id: string) => void;
    add: () => void; rename: (title: string) => void;
  };

  constructor(callbacks: LibraryView["callbacks"]) {
    this.callbacks = callbacks;
    element("new-pad").onclick = callbacks.add;
    element<HTMLInputElement>("filter-pads").oninput = () => this.renderList();
  }

  render(pads: Pad[], currentId: string): void {
    this.pads = pads;
    this.currentId = currentId;
    this.renderList();
    const tabs = element("query-tabs");
    tabs.replaceChildren();
    for (const pad of pads) {
      if (pad.id === currentId) {
        const tab = document.createElement("div");
        tab.className = "query-tab active";
        const icon = document.createElement("span");
        icon.className = "file-icon";
        icon.textContent = "rs";
        const input = document.createElement("input");
        input.id = "pad-title";
        input.value = pad.title;
        input.maxLength = 256;
        input.setAttribute("aria-label", "Scratchpad title");
        input.oninput = () => {
          this.callbacks.rename(input.value);
          this.renderList();
        };
        tab.append(icon, input);
        tabs.append(tab);
      } else {
        const button = document.createElement("button");
        button.className = "query-tab";
        button.textContent = pad.title || "Untitled query";
        button.onclick = () => this.callbacks.select(pad.id);
        tabs.append(button);
      }
    }
    this.setDisabled(this.disabled);
  }

  private renderList(): void {
    const list = element("pads");
    list.replaceChildren();
    const filter = element<HTMLInputElement>("filter-pads").value.toLocaleLowerCase();
    for (const pad of this.pads.filter((item) => item.title.toLocaleLowerCase().includes(filter))) {
      const row = document.createElement("div");
      row.className = `pad-row${pad.id === this.currentId ? " selected" : ""}`;
      const button = document.createElement("button");
      button.className = "pad-select";
      button.setAttribute("aria-current", pad.id === this.currentId ? "page" : "false");
      const icon = document.createElement("span");
      icon.textContent = "rs";
      icon.className = "file-icon";
      const title = document.createElement("span");
      title.textContent = pad.title || "Untitled query";
      button.title = title.textContent;
      button.append(icon, title);
      button.onclick = () => this.callbacks.select(pad.id);
      const remove = document.createElement("button");
      remove.className = "remove-pad icon-button";
      remove.textContent = "\u00d7";
      remove.title = "Delete scratchpad";
      remove.setAttribute("aria-label", `Delete ${pad.title || "Untitled query"}`);
      remove.onclick = () => this.callbacks.remove(pad.id);
      button.disabled = remove.disabled = this.disabled;
      row.append(button, remove);
      list.append(row);
    }
    if (!list.childElementCount) {
      const empty = document.createElement("p");
      empty.className = "muted";
      empty.textContent = "No matching queries";
      list.append(empty);
    }
  }

  setDisabled(value: boolean): void {
    this.disabled = value;
    element<HTMLButtonElement>("new-pad").disabled = value;
    for (const control of document.querySelectorAll<HTMLButtonElement | HTMLInputElement>("#pads button, #query-tabs button, #query-tabs input")) {
      control.disabled = value;
    }
  }
}
