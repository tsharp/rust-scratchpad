import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "win32") throw new Error("The native smoke test currently requires Windows/WebView2.");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temporary = await mkdtemp(path.join(tmpdir(), "rpad-smoke-"));
const server = createServer();
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
const port = server.address().port;
await new Promise((resolve) => server.close(resolve));

const application = spawn(process.env.RPAD_TEST_BINARY ?? path.join(root, "target", "debug", "rpad.exe"), [], {
  cwd: root,
  env: {
    ...process.env,
    RPAD_TEST_ROOT: temporary,
    WEBVIEW2_USER_DATA_FOLDER: path.join(temporary, "webview"),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
let processError;
let nativeLog = "";
application.on("error", (error) => { processError = error; });
for (const stream of [application.stdout, application.stderr]) {
  stream.on("data", (chunk) => { nativeLog = (nativeLog + chunk.toString()).slice(-16000); });
}
const exited = new Promise((resolve) => application.once("close", resolve));
const pending = new Map();
let sequence = 0;
let socket;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(action, description, timeout = 60000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (processError) throw processError;
    if (application.exitCode !== null) throw new Error(`App exited early: ${nativeLog}`);
    const result = await action();
    if (result) return result;
    await delay(250);
  }
  const ui = socket?.readyState === WebSocket.OPEN
    ? await evaluate('({ title: document.querySelector("#pad-title")?.value, save: document.querySelector("#save-status")?.textContent, notice: document.querySelector("#notice")?.textContent, status: document.querySelector("#run-status")?.textContent, analyzer: document.querySelector("#analyzer-status")?.textContent, output: document.querySelector("#output")?.textContent?.slice(-5000), code: document.querySelector("#editor .view-lines")?.innerText, suggestions: document.querySelector(".suggest-widget")?.innerText?.slice(0, 2000), suggestionClass: document.querySelector(".suggest-widget")?.className, focus: document.activeElement?.outerHTML?.slice(0, 1000) })')
    : undefined;
  throw new Error(`Timed out: ${description}\nUI: ${JSON.stringify(ui)}\n${nativeLog}`);
}

function cdp(method, params = {}) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`CDP timeout: ${method}`));
    }, 120000);
    pending.set(id, { resolve, reject, timeout });
    socket.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const result = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}

const invoke = (command, args = {}) => evaluate(`window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`);
const text = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? ""`);
const click = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);

async function fill(selector, value) {
  await evaluate(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    input.value = ${JSON.stringify(value)};
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
}

try {
  const target = await until(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      return (await response.json()).find((target) => target.type === "page" && target.webSocketDebuggerUrl);
    } catch (error) {
      if (error.cause?.code === "ECONNREFUSED" || error.cause?.code === "ECONNRESET") return undefined;
      throw error;
    }
  }, "WebView2 debug endpoint");
  socket = new WebSocket(target.webSocketDebuggerUrl);
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    if (message.method === "Runtime.exceptionThrown") nativeLog += `\nJS error: ${JSON.stringify(message.params)}`;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timeout);
    if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
    else entry.resolve(message.result);
  });
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  await cdp("Runtime.enable");
  await cdp("Page.bringToFront");
  await until(() => evaluate('Boolean(document.querySelector("#run") && !document.querySelector("#run").disabled)'), "desktop UI ready");
  assert.equal(await evaluate('document.querySelector("#notice").hidden'), true);

  await fill("#pad-title", "Native smoke pad");
  await until(async () => (await invoke("load_library")).pads[0].title === "Native smoke pad", "autosave", 15000);
  console.log("PASS native IPC and autosave");

  await click("#run");
  await until(async () => (await text("#run-status")).startsWith("Completed"), "expression execution");
  assert.match(await text("#output"), /2,\s+4,\s+6,\s+8,\s+10/);
  assert.deepEqual(await evaluate('Array.from(document.querySelectorAll("#data tbody tr")).map(row => row.lastElementChild.textContent)'), ["2", "4", "6", "8", "10"]);
  assert.equal(await evaluate('document.querySelector("#data").hidden'), false);
  await click("#output-tab");
  assert.equal(await evaluate('document.querySelector("#output").hidden'), false);
  await evaluate('document.querySelector("#results-splitter").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }))');
  assert.equal(await evaluate('document.querySelector("#results-splitter").getAttribute("aria-valuenow")'), "55");
  await click("#toggle-library");
  assert.equal(await evaluate('document.querySelector("#app").classList.contains("library-hidden")'), true);
  await click("#toggle-library");
  console.log("PASS expression execution through the actual UI");

  await click("#toggle-crates");
  await fill("#crate-name", "serde_json");
  await fill("#crate-version", "1");
  await evaluate('document.querySelector("#crate-form").requestSubmit()');
  await until(async () => (await text("#run-status")).startsWith("Dependencies ready"), "crate prebuild", 120000);
  const library = await invoke("load_library");
  assert.equal(library.pads[0].dependencies[0].name, "serde_json");
  library.pads[0].code = 'serde_json::json!({ "answer": 42 })';
  await invoke("save_library", { library });
  await cdp("Page.reload");
  await until(() => evaluate('Boolean(document.querySelector("#run") && !document.querySelector("#run").disabled)'), "reloaded UI");
  assert.equal(await evaluate('document.querySelector("#pad-title").value'), "Native smoke pad");
  await click("#run");
  await until(async () => (await text("#run-status")).startsWith("Completed"), "crate-backed query");
  assert.match(await text("#output"), /42/);
  console.log("PASS crate prebuild, persistence, and cached execution");

  const structured = await invoke("load_library");
  structured.pads[0].mode = "statements";
  structured.pads[0].code = 'println!("{}", serde_json::json!([{"name":"<script>","details":{"values":[1,2]}},{"name":"second","details":null}]));';
  await invoke("save_library", { library: structured });
  await cdp("Page.reload");
  await until(() => evaluate('Boolean(document.querySelector("#run") && !document.querySelector("#run").disabled)'), "structured results UI");
  await evaluate('document.querySelector(".monaco-editor [role=textbox]").focus()');
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", modifiers: 2, windowsVirtualKeyCode: 13 });
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await until(async () => (await text("#run-status")).startsWith("Completed"), "Ctrl+Enter from the editor");
  assert.equal(await evaluate('document.querySelector("#data").hidden'), false);
  assert.equal(await evaluate('document.querySelectorAll("#data tbody tr").length'), 2);
  assert.equal(await evaluate('document.querySelector("#data script")'), null);
  assert.match(await text("#data"), /<script>/);
  await click("#data summary");
  assert.equal(await evaluate('document.querySelector("#data details").open'), true);
  await click("#output-tab");
  assert.match(await text("#output"), /"values":\[1,2\]/);
  console.log("PASS editor run shortcut and expandable JSON tables with safe text rendering");

  const bounded = await invoke("load_library");
  bounded.pads[0].code = `let rows: Vec<_> = (0..205).map(|row| {
    let mut object = serde_json::Map::new();
    for column in 0..25 { object.insert(format!("column_{column:02}"), serde_json::json!(row * 25 + column)); }
    serde_json::Value::Object(object)
  }).collect();
  println!("{}", serde_json::json!(rows));`;
  await invoke("save_library", { library: bounded });
  await cdp("Page.reload");
  await until(() => evaluate('Boolean(document.querySelector("#run") && !document.querySelector("#run").disabled)'), "bounded results UI");
  await click("#run");
  await until(async () => (await text("#run-status")).startsWith("Completed"), "bounded result rendering");
  assert.equal(await evaluate('document.querySelectorAll("#data tbody tr").length'), 200);
  assert.equal(await evaluate('document.querySelectorAll("#data thead th").length'), 21);
  assert.equal(await evaluate('document.querySelectorAll("#data .value-number").length'), 2000);
  assert.match(await text("#output"), /"column_24"/);
  await click("#new-pad");
  assert.equal(await text("#run-status"), "");
  await click("#query-tabs button");
  assert.equal(await evaluate('document.querySelectorAll("#data tbody tr").length'), 200);
  await until(async () => (await invoke("load_library")).pads.length === 2, "new query autosave");
  console.log("PASS exact table limits and per-query result history");

  const looping = await invoke("load_library");
  looping.pads[0].mode = "program";
  looping.pads[0].code = 'fn main() { println!("running-from-ui"); loop { std::thread::sleep(std::time::Duration::from_millis(50)); } }';
  await invoke("save_library", { library: looping });
  await cdp("Page.reload");
  await until(() => evaluate('Boolean(document.querySelector("#run") && !document.querySelector("#run").disabled)'), "program UI");
  await click("#run");
  await until(async () => (await text("#output")).includes("running-from-ui"), "running program");
  await click("#stop");
  await until(async () => (await text("#run-status")).startsWith("Stopped"), "Stop button cancellation");
  console.log("PASS cancellation through the actual UI");

  const updated = await invoke("load_library");
  updated.pads[0].mode = "expression";
  updated.pads[0].code = 'String::from("hello").';
  await invoke("save_library", { library: updated });
  await cdp("Page.reload");
  await until(async () => (await text("#analyzer-status")).includes("connected"), "rust-analyzer connection");
  await evaluate('document.querySelector(".monaco-editor [role=textbox]").focus()');
  await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "End", code: "End", modifiers: 2, windowsVirtualKeyCode: 35 });
  await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "End", code: "End", windowsVirtualKeyCode: 35 });
  await until(async () => {
    await key("Escape", "Escape", 27);
    await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: " ", code: "Space", modifiers: 2, windowsVirtualKeyCode: 32 });
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space", windowsVirtualKeyCode: 32 });
    await delay(2000);
    return evaluate('Boolean(document.querySelector(".suggest-widget.visible .monaco-list-row"))');
  }, "Monaco rust-analyzer completion", 90000);
  console.log("PASS Monaco completion with the real language server");

  async function key(key, code, windowsVirtualKeyCode, modifiers = 0) {
    await cdp("Input.dispatchKeyEvent", { type: "keyDown", key, code, modifiers, windowsVirtualKeyCode });
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode });
  }

  async function replaceCode(code) {
    await key("Escape", "Escape", 27);
    await evaluate('document.querySelector(".monaco-editor [role=textbox]").focus()');
    await key("a", "KeyA", 65, 2);
    await cdp("Input.insertText", { text: code });
  }

  const suggestionsContain = (label) => evaluate(`Array.from(
    document.querySelectorAll(".suggest-widget.visible .monaco-list-row")
  ).some(row => row.textContent.includes(${JSON.stringify(label)}))`);

  await replaceCode('String::from("hello")');
  await cdp("Input.insertText", { text: "." });
  await until(() => evaluate('Boolean(document.querySelector(".suggest-widget.visible .monaco-list-row"))'), "automatic method suggestions after typing a dot");
  await cdp("Input.insertText", { text: "len" });
  await until(() => evaluate('Boolean(document.querySelector(".suggest-widget.visible .monaco-list-row.focused")?.textContent.includes("len"))'), "filtered len suggestion");
  await key("Tab", "Tab", 9);
  await until(async () => (await invoke("load_library")).pads[0].code === 'String::from("hello").len()', "accepting method completion with Tab");
  console.log("PASS automatic method completion and Tab acceptance without Ctrl+Space");

  await replaceCode("Str");
  await cdp("Input.insertText", { text: "i" });
  await until(() => suggestionsContain("String"), "automatic identifier suggestions");
  console.log("PASS automatic identifier completion");

  await replaceCode("serde_json:");
  await cdp("Input.insertText", { text: ":" });
  await until(() => evaluate('Boolean(document.querySelector(".suggest-widget.visible .monaco-list-row"))'), "automatic crate suggestions after typing ::");
  for (const character of "Val") await cdp("Input.insertText", { text: character });
  await until(() => suggestionsContain("Value"), "automatic completion from an added crate");
  await until(() => evaluate('Boolean(document.querySelector(".suggest-widget.visible .monaco-list-row.focused")?.textContent.startsWith("Value"))'), "filtered Value suggestion");
  await key("Tab", "Tab", 9);
  await until(async () => (await invoke("load_library")).pads[0].code === "serde_json::Value", "accepting added-crate completion with Tab");
  console.log("PASS automatic added-crate completion after typing ::");

  await click("#toggle-cache");
  await click("#purge");
  await click("#confirm-purge");
  await until(async () => (await text("#analyzer-status")).includes("paused"), "cache purge");
  const stats = await invoke("cache_stats");
  assert.equal(stats.environmentCount, 0);
  assert.ok(stats.downloadBytes < 1024 * 1024);
  assert.equal((await invoke("load_library")).pads[0].title, "Native smoke pad");
  const persisted = JSON.parse(await readFile(path.join(temporary, "data", "library.json"), "utf8"));
  assert.equal(persisted.pads[0].code, "serde_json::Value");
  console.log("PASS cache cleanup preserves saved pads");

  await fill("#pad-title", "Saved on close");
  await evaluate('void window.__TAURI_INTERNALS__.invoke("plugin:window|close", { label: "main" })');
  let closeTimeout;
  try {
    await Promise.race([
      exited,
      new Promise((_, reject) => {
        closeTimeout = setTimeout(() => reject(new Error("Native close did not finish in 15s")), 15000);
      }),
    ]);
  } finally {
    clearTimeout(closeTimeout);
  }
  const closedLibrary = JSON.parse(await readFile(path.join(temporary, "data", "library.json"), "utf8"));
  assert.equal(closedLibrary.pads[0].title, "Saved on close");
  console.log("PASS native close flushes pending edits and shuts down");
  socket.close();
  socket = undefined;
  console.log("Desktop smoke test passed.");
} finally {
  socket?.close();
  if (application.exitCode === null) {
    application.kill();
    await exited;
  }
  for (const entry of pending.values()) {
    clearTimeout(entry.timeout);
    entry.reject(new Error("Smoke test ended"));
  }
  await rm(temporary, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
}
