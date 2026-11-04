import { formatBytes, type CachePolicy, type CacheStats, type Dependency } from "../types";
import { element } from "./dom";

export const toolsMarkup = `
  <aside id="tools" class="tools" hidden>
    <header class="tools-heading"><div role="tablist" aria-label="Query tools">
      <button id="crates-tab" role="tab" aria-controls="crates-panel" aria-selected="true">Crates</button>
      <button id="cache-tab" role="tab" aria-controls="cache-panel" aria-selected="false">Cache</button>
    </div><button id="close-tools" class="icon-button" aria-label="Close query tools">&times;</button></header>
    <section id="crates-panel" role="tabpanel" aria-labelledby="crates-tab">
      <div id="dependencies"></div>
      <form id="crate-form">
        <label for="crate-name">Crate name</label><input id="crate-name" placeholder="serde_json" required pattern="[A-Za-z][A-Za-z0-9_-]*" maxlength="64" autocomplete="off" />
        <label for="crate-version">Version requirement</label><input id="crate-version" value="1" required />
        <label for="crate-features">Features</label><input id="crate-features" placeholder="derive, std" />
        <label class="checkbox-label"><input id="default-features" type="checkbox" checked />Default features</label>
        <button type="submit" class="primary full-width" id="add-crate">Add &amp; prebuild</button>
      </form>
    </section>
    <section id="cache-panel" role="tabpanel" aria-labelledby="cache-tab" hidden>
      <div class="cache-total"><strong id="cache-size">--</strong><span id="cache-limit"></span></div>
      <div class="meter"><div id="cache-meter"></div></div>
      <p id="cache-detail" class="muted"></p><p id="cache-warning" class="warning" hidden></p>
      <form id="cache-form">
        <div class="form-pair"><div><label for="cache-budget">Budget (MiB)</label><input id="cache-budget" type="number" min="64" max="102400" value="2048" required /></div><div><label for="cache-age">Keep (days)</label><input id="cache-age" type="number" min="1" max="365" value="14" required /></div></div>
        <button id="save-policy" type="submit" class="full-width">Apply limits &amp; clean</button>
      </form>
      <div class="cache-actions"><button id="clean">Clean unused</button><button id="purge">Clear all</button></div>
    </section>
  </aside>
`;

export class ToolsView {
  private panel: "crates" | "cache" | undefined;
  private disabled = false;

  constructor(callbacks: {
    add: (dependency: Dependency) => void; remove: (name: string) => void;
    policy: (policy: CachePolicy) => void; clean: (all: boolean) => void;
  }) {
    element("toggle-crates").onclick = () => this.open("crates", true);
    element("toggle-cache").onclick = () => this.open("cache", true);
    element("crates-tab").onclick = () => this.open("crates");
    element("cache-tab").onclick = () => this.open("cache");
    element("close-tools").onclick = () => this.open();
    for (const [id, other] of [["crates-tab", "cache-tab"], ["cache-tab", "crates-tab"]]) {
      element(id).onkeydown = (event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        element(other).click();
        element(other).focus();
      };
    }
    element<HTMLFormElement>("crate-form").onsubmit = (event) => {
      event.preventDefault();
      if (this.disabled) return;
      callbacks.add({
        name: element<HTMLInputElement>("crate-name").value.trim(),
        version: element<HTMLInputElement>("crate-version").value.trim(),
        features: element<HTMLInputElement>("crate-features").value.split(",").map((feature) => feature.trim()).filter(Boolean),
        defaultFeatures: element<HTMLInputElement>("default-features").checked,
      });
    };
    element<HTMLFormElement>("cache-form").onsubmit = (event) => {
      event.preventDefault();
      if (!this.disabled) callbacks.policy({
        maxBytes: Number(element<HTMLInputElement>("cache-budget").value) * 1024 ** 2,
        maxAgeDays: Number(element<HTMLInputElement>("cache-age").value),
      });
    };
    element("clean").onclick = () => callbacks.clean(false);
    element("purge").onclick = () => element<HTMLDialogElement>("confirm-dialog").showModal();
    element("cancel-purge").onclick = () => element<HTMLDialogElement>("confirm-dialog").close();
    element("confirm-purge").onclick = () => {
      element<HTMLDialogElement>("confirm-dialog").close();
      callbacks.clean(true);
    };
    this.remove = callbacks.remove;
  }

  private readonly remove: (name: string) => void;

  private open(panel?: "crates" | "cache", toggle = false): void {
    this.panel = toggle && this.panel === panel ? undefined : panel;
    element("tools").hidden = !this.panel;
    element("tools").parentElement?.classList.toggle("tools-open", Boolean(this.panel));
    for (const name of ["crates", "cache"] as const) {
      const active = name === this.panel;
      element(`${name}-panel`).hidden = !active;
      element(`${name}-tab`).setAttribute("aria-selected", String(active));
      element(`${name}-tab`).tabIndex = active ? 0 : -1;
      element(`toggle-${name}`).setAttribute("aria-expanded", String(active));
    }
  }

  dependencies(dependencies: Dependency[]): void {
    element("crate-count").textContent = String(dependencies.length);
    const list = element("dependencies");
    list.replaceChildren();
    for (const dependency of dependencies) {
      const row = document.createElement("div");
      row.className = "dependency";
      const text = document.createElement("div");
      const name = document.createElement("strong");
      name.textContent = dependency.name;
      const detail = document.createElement("small");
      detail.textContent = [dependency.version, ...dependency.features, ...(dependency.defaultFeatures ? [] : ["no defaults"])].join(" / ");
      text.append(name, detail);
      const remove = document.createElement("button");
      remove.className = "icon-button";
      remove.textContent = "\u00d7";
      remove.setAttribute("aria-label", `Remove ${dependency.name}`);
      remove.disabled = this.disabled;
      remove.onclick = () => this.remove(dependency.name);
      row.append(text, remove);
      list.append(row);
    }
  }

  policy(policy: CachePolicy): void {
    element<HTMLInputElement>("cache-budget").value = String(policy.maxBytes / 1024 ** 2);
    element<HTMLInputElement>("cache-age").value = String(policy.maxAgeDays);
  }

  cache(stats: CacheStats): void {
    element("cache-size").textContent = formatBytes(stats.totalBytes);
    element("cache-limit").textContent = `/ ${formatBytes(stats.maxBytes)}`;
    element("cache-meter").style.width = `${Math.min(100, stats.totalBytes / stats.maxBytes * 100)}%`;
    element("cache-detail").textContent = `${stats.environmentCount} builds / ${formatBytes(stats.downloadBytes)} downloads`;
    element("cache-detail").title = stats.path;
    element("cache-warning").hidden = !stats.overBudget;
    element("cache-warning").textContent = stats.overBudget ? "Active build exceeds the budget. It is protected until cleanup." : "";
  }

  setDisabled(value: boolean): void {
    this.disabled = value;
    for (const control of document.querySelectorAll<HTMLButtonElement | HTMLInputElement>("#tools form input, #tools form button, #dependencies button, #clean, #purge, #confirm-purge")) {
      control.disabled = value;
    }
  }
}
