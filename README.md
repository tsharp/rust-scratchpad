# Rpad

A local Rust scratchpad inspired by LINQPad. Tauri 2 hosts a TypeScript UI and
Monaco editor; real Cargo and rust-analyzer provide execution and language
intelligence. No account or hosted execution service.

## Run

Install Node.js 22.12+ (or 24+), a current stable Rust toolchain, and the
[Tauri desktop prerequisites](https://v2.tauri.app/start/prerequisites/).
On Windows these include MSVC C++ Build Tools, the Windows SDK, and WebView2.

```powershell
rustup component add rust-analyzer rust-src
npm ci
npm run tauri dev
```

`npm run dev` alone is a browser-only UI preview: it cannot run Rust or save pads.
Build a desktop installer with `npm run tauri build`, or a standalone development
executable with `npm run tauri build -- --debug --no-bundle`.

## Query modes

- **Expression:** the final value is printed using pretty `Debug` formatting.
  For example, `(1..=10).filter(|n| n % 2 == 0).collect::<Vec<_>>()`.
  The value must implement `Debug`.
- **Statements:** write statements without a `main` function. Use `println!` or
  `dbg!` for output; `?` is supported for errors implementing `std::error::Error`.
- **Program:** supply a complete Rust program, including `fn main()`. An async
  runtime works here too: add `tokio` with `macros,rt-multi-thread` features and
  use `#[tokio::main]`.

Suggestions appear automatically while typing identifiers and after `.` or `::`,
including types and functions from added crates. Use the arrow keys to select a
suggestion and **Tab** to accept it. Automatic suggestions stay off inside
comments and strings; **Ctrl+Space** requests suggestions manually.

**Ctrl+Enter / Cmd+Enter** or **F5** runs the current pad. Hovering shows type/docs,
and **Ctrl+S / Cmd+S** saves immediately.
Edits also autosave locally; closing flushes pending edits and stops running code.
Stop terminates the query/build process group, including child processes.
Output is streamed, with a 4 MiB limit per stream and a bounded rendered history.

Pads, titles, modes, dependency declarations, and cache settings survive restarts.
Compiler output is shown in Results. The Problems pane and editor squiggles come
from rust-analyzer, with generated wrapper line numbers mapped back to your code.
The first completion can take time while the language server indexes Rust.
Auto-import completion is disabled because imports into generated wrappers cannot
always be mapped safely; explicit `use` statements work.

## Crates and reusable builds

Enter a crates.io name, Cargo version requirement, optional comma-separated
features, and whether to enable default features. **Add & prebuild** downloads
and compiles the dependencies before running a query. To change a dependency,
remove it and add it again.

For example, add `serde_json` version `1`, then run this expression:

```rust
serde_json::json!({ "answer": 42, "values": [1, 2, 3] })
```

Dependencies are compiled **locally**, not fetched as arbitrary precompiled
binaries. Rust libraries depend on the exact compiler, target, dependency graph,
and features; there is no generally portable crates.io binary format.

- A normalized dependency set and the `rustc -vV` fingerprint identify an
  environment. Pads sharing that environment reuse its compiled dependencies.
- Each environment owns a Cargo project, lockfile, and target directory. Cargo
  decides which artifacts can be reused; editing query code does not rebuild
  unchanged dependencies.
- The lockfile pins resolved versions for that cached environment. Clearing or
  evicting it allows fresh resolution within the declared version requirements.
- Debug symbols and incremental compilation are disabled for scratchpad builds
  to reduce disk usage. Generated queries use Rust edition 2021.
- Downloaded sources, archives, and registry metadata are shared in an
  **Rpad-owned Cargo home**, never your normal Cargo cache.

Tools are resolved through `rustup which` when available, otherwise PATH. This
avoids mixing competing executable shims on Windows. Custom installations can
set `RPAD_CARGO`, `RPAD_RUSTC`, and `RPAD_RUST_ANALYZER` to executable paths before
launching Rpad; use matching Cargo/Rust/compiler-source versions.

## Disk policy

The default budget is **2 GiB**, with **14-day** expiry. Both are editable in the
Build cache panel. Cleanup runs at startup, when switching dependency
environments, after builds/runs, and on orderly exit.

- Inactive environments expire by age and are evicted least-recently-used first
  when over budget.
- The current working environment and registry sources needed by the analyzer
  are protected. The budget is therefore a **soft limit**, not a sandbox or
  hard filesystem quota: an active build may exceed it. The UI reports this.
- **Clean unused** stops the analyzer and applies the age/budget policy.
  **Clear all** additionally removes every cached environment and downloaded
  registry; editing a pad reconnects the analyzer.
- Downloaded registry files are removed when expired or over budget only while
  no analyzer/build is using them. Registry metadata/accounting files may remain.
- Saved pads live in Tauri's app-data directory, separate from the app-cache
  directory. Cleanup never removes pads, your regular Cargo cache, or toolchains.
  Hover the cache details to see the managed cache location.

The Rust toolchain and application development build directory are outside this
runtime budget. Cold starts after eviction require downloads and compilation.

## Trust boundary and current scope

**This is not a sandbox.** Rust code, Cargo build scripts, procedural macros,
and their descendants run with your user permissions. Adding a crate can execute
its build scripts, including during language analysis. Only use trusted code and
crates. Cargo needs network access for uncached crates. stdin is closed for
queries; interactive terminal programs are not supported.

This MVP provides a persistent scratchpad, text/Debug results, crates, caching,
completion, hover, and diagnostics. It does not yet include LINQPad's interactive
object/table visualizer, debugger, SQL connections, or cross-session REPL state.
The desktop UI is designed for Windows, macOS, and Linux; automated native smoke
coverage currently targets Windows.

## Checks

```powershell
npm test
npm run build
cargo test --manifest-path .\src-tauri\Cargo.toml --lib --no-default-features
cargo clippy --manifest-path .\src-tauri\Cargo.toml --all-targets -- -D warnings
```

Real-toolchain integration tests (including crates.io downloads and
rust-analyzer) are opt-in:

```powershell
cargo test --manifest-path .\src-tauri\Cargo.toml --lib --no-default-features -- --include-ignored
```

Windows native smoke test, after building the debug executable:

```powershell
npm run tauri build -- --debug --no-bundle
npm run test:desktop
```

Set `RPAD_TEST_BINARY` to another debug executable's path to test an updated build
without closing a running copy that Windows has locked.

It uses an isolated temporary library/cache and a loopback-only WebView2 debug
port, then shuts down the app and removes its temporary files. `RPAD_TEST_ROOT`
is honored only by debug builds for this isolation.
