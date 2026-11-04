import { element } from "./dom";

export function installLayout(): void {
  const app = element("app");
  const toggle = element<HTMLButtonElement>("toggle-library");
  toggle.onclick = () => {
    const hidden = app.classList.toggle("library-hidden");
    toggle.setAttribute("aria-expanded", String(!hidden));
  };
  element("dismiss-notice").onclick = () => { element("notice").hidden = true; };

  const container = element("results-splitter").parentElement;
  if (!container) throw new Error("Missing editor/results container.");
  const splitter = element("results-splitter");
  let share = 60;
  const resize = (value: number) => {
    const height = container.getBoundingClientRect().height;
    const min = Math.max(25, 100 / height * 100);
    const max = Math.min(80, (height - 105) / height * 100);
    share = Math.max(min, Math.min(max, value));
    container.style.setProperty("--editor-share", `${share}%`);
    splitter.setAttribute("aria-valuemin", String(Number(min.toFixed(2))));
    splitter.setAttribute("aria-valuemax", String(Number(max.toFixed(2))));
    splitter.setAttribute("aria-valuenow", String(Number(share.toFixed(2))));
  };
  new ResizeObserver(() => resize(share)).observe(container);
  splitter.onpointerdown = (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    splitter.setPointerCapture(event.pointerId);
    container.classList.add("resizing");
  };
  splitter.onpointermove = (event) => {
    if (!splitter.hasPointerCapture(event.pointerId)) return;
    const bounds = container.getBoundingClientRect();
    resize((event.clientY - bounds.top) / bounds.height * 100);
  };
  splitter.onlostpointercapture = () => container.classList.remove("resizing");
  splitter.onpointerup = (event) => {
    if (splitter.hasPointerCapture(event.pointerId)) splitter.releasePointerCapture(event.pointerId);
  };
  splitter.onkeydown = (event) => {
    if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    resize(event.key === "Home" ? 25 : event.key === "End" ? 80 : share + (event.key === "ArrowUp" ? -5 : 5));
  };
}
