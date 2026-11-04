use crate::{
    cache::{Cache, CacheStats},
    lsp::Analyzer,
    model::{CachePolicy, Dependency, OutputEvent, Pad, Result, normalized_dependencies, source},
    process::{Sink, command, execute, rust_tool},
};
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::atomic::AtomicBool,
    time::Instant,
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunResult {
    pub code: Option<i32>,
    pub cancelled: bool,
    pub elapsed_ms: u128,
    pub environment: String,
    pub cache: CacheStats,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Analysis {
    pub diagnostics: Value,
    pub prefix_lines: u32,
}

#[derive(Serialize)]
struct CargoDependency<'a> {
    version: &'a str,
    features: &'a [String],
    #[serde(rename = "default-features")]
    default_features: bool,
}

pub struct Engine {
    pub cache: Cache,
    analyzer: Option<Analyzer>,
    active_key: Option<String>,
    fingerprint: Option<String>,
}

pub fn environment_key(dependencies: &[Dependency], fingerprint: &str) -> Result<String> {
    let normalized = normalized_dependencies(dependencies)?;
    let data = serde_json::to_vec(&(normalized, fingerprint, "rpad-environment-v1"))
        .map_err(|e| e.to_string())?;
    // Keep MSVC build-script object paths below Windows' traditional path limit.
    Ok(format!("{:x}", Sha256::digest(data))[..32].into())
}

impl Engine {
    pub fn new(cache_root: PathBuf) -> Result<Self> {
        Ok(Self {
            cache: Cache::new(cache_root)?,
            analyzer: None,
            active_key: None,
            fingerprint: None,
        })
    }

    pub fn stop_analyzer(&mut self) {
        self.analyzer = None;
        self.active_key = None;
    }

    fn toolchain(&mut self) -> Result<String> {
        if let Some(fingerprint) = &self.fingerprint {
            return Ok(fingerprint.clone());
        }
        let output = command(&rust_tool("rustc", "RPAD_RUSTC"))
            .arg("-vV")
            .output()
            .map_err(|e| format!("Rust is required. Install a toolchain with rustup: {e}"))?;
        if !output.status.success() {
            return Err(format!(
                "Cannot inspect Rust toolchain: {}",
                String::from_utf8_lossy(&output.stderr)
            ));
        }
        let fingerprint = String::from_utf8(output.stdout).map_err(|e| e.to_string())?;
        self.fingerprint = Some(fingerprint.clone());
        Ok(fingerprint)
    }

    fn prepare(&mut self, pad: &Pad, policy: &CachePolicy) -> Result<(String, PathBuf)> {
        pad.validate()?;
        let fingerprint = self.toolchain()?;
        let key = environment_key(&pad.dependencies, &fingerprint)?;
        if self.active_key.as_ref() != Some(&key) {
            self.stop_analyzer();
            self.cache.prune(policy, None, false)?;
            self.active_key = Some(key.clone());
        }
        let root = self.cache.environment(&key)?;
        fs::create_dir_all(root.join("src")).map_err(|e| e.to_string())?;
        let dependencies = normalized_dependencies(&pad.dependencies)?;
        let cargo_dependencies: BTreeMap<_, _> = dependencies
            .iter()
            .map(|dependency| {
                (
                    dependency.name.as_str(),
                    CargoDependency {
                        version: &dependency.version,
                        features: &dependency.features,
                        default_features: dependency.default_features,
                    },
                )
            })
            .collect();
        let manifest = format!(
            "[package]\nname = \"rpad_query\"\nversion = \"0.0.0\"\nedition = \"2021\"\n\
             [workspace]\n\
             [profile.dev]\ndebug = 0\nincremental = false\n\
             {}",
            toml::to_string(&BTreeMap::from([("dependencies", cargo_dependencies)]))
                .map_err(|e| e.to_string())?
        );
        write_changed(&root.join("Cargo.toml"), &manifest)?;
        write_changed(
            &root.join("src").join("lib.rs"),
            "// Dependency prebuild target.\n",
        )?;
        write_changed(&root.join("src").join("main.rs"), &source(pad).text)?;
        self.cache.touch(&key)?;
        Ok((key, root))
    }

    fn cargo(&self, root: &Path) -> std::process::Command {
        let mut cargo = command(&rust_tool("cargo", "RPAD_CARGO"));
        cargo
            .current_dir(root)
            .env("CARGO_HOME", self.cache.cargo_home())
            .env("CARGO_TARGET_DIR", root.join("target"))
            .env("CARGO_TERM_COLOR", "never");
        cargo.env("RUSTC", rust_tool("rustc", "RPAD_RUSTC"));
        cargo
    }

    pub fn run(
        &mut self,
        pad: &Pad,
        policy: &CachePolicy,
        prebuild: bool,
        run_id: &str,
        cancelled: &AtomicBool,
        sink: &Sink,
    ) -> Result<RunResult> {
        let started = Instant::now();
        let (key, root) = self.prepare(pad, policy)?;
        sink(OutputEvent {
            run_id: run_id.into(),
            stream: "system".into(),
            text: if prebuild {
                "Downloading and prebuilding dependencies…\n"
            } else {
                "Building query (cached dependencies are reused)…\n"
            }
            .into(),
        });
        let mut cargo = self.cargo(&root);
        cargo.arg("build");
        if prebuild {
            cargo.arg("--lib");
        } else {
            cargo.args(["--bin", "rpad_query"]);
        }
        // Once resolved, keep the same exact dependency graph until this cache is evicted.
        if root.join("Cargo.lock").exists() {
            cargo.arg("--locked");
        }
        let mut result = execute(cargo, cancelled, run_id, sink)?;
        if !prebuild && result.code == Some(0) && !result.cancelled {
            sink(OutputEvent {
                run_id: run_id.into(),
                stream: "system".into(),
                text: "── Results ──\n".into(),
            });
            let binary = root
                .join("target")
                .join("debug")
                .join(format!("rpad_query{}", std::env::consts::EXE_SUFFIX));
            let mut program = command(binary.to_str().ok_or("Invalid executable path")?);
            program.current_dir(&root);
            result = execute(program, cancelled, run_id, sink)?;
        }
        self.cache.touch(&key)?;
        let cache = self.cache.prune(policy, Some(&key), false)?;
        Ok(RunResult {
            code: result.code,
            cancelled: result.cancelled,
            elapsed_ms: started.elapsed().as_millis(),
            environment: key,
            cache,
        })
    }

    fn analyzer(&mut self, pad: &Pad, policy: &CachePolicy) -> Result<&mut Analyzer> {
        let (_, root) = self.prepare(pad, policy)?;
        if self.analyzer.is_none() {
            self.analyzer = Some(Analyzer::start(&root, &self.cache.cargo_home())?);
        }
        let analyzer = self.analyzer.as_mut().ok_or("Analyzer was not started")?;
        analyzer.synchronize(&source(pad).text)?;
        Ok(analyzer)
    }

    pub fn analyze(&mut self, pad: &Pad, policy: &CachePolicy) -> Result<Analysis> {
        let diagnostics = self.analyzer(pad, policy)?.diagnostics()?;
        Ok(Analysis {
            diagnostics,
            prefix_lines: source(pad).prefix_lines,
        })
    }

    pub fn language_request(
        &mut self,
        pad: &Pad,
        policy: &CachePolicy,
        method: &str,
        line: u32,
        character: u32,
    ) -> Result<Value> {
        if !matches!(method, "textDocument/completion" | "textDocument/hover") {
            return Err("Unsupported language request.".into());
        }
        let prefix = source(pad).prefix_lines;
        let analyzer = self.analyzer(pad, policy)?;
        let result = analyzer.request(
            method,
            json!({
                "textDocument": { "uri": analyzer.uri },
                "position": { "line": line + prefix, "character": character }
            }),
        );
        if result.is_err() {
            self.stop_analyzer();
        }
        result
    }

    pub fn cleanup(&mut self, policy: &CachePolicy, clear: bool) -> Result<CacheStats> {
        self.stop_analyzer();
        self.cache.prune(policy, None, clear)
    }
}

fn write_changed(path: &Path, content: &str) -> Result<()> {
    match fs::read_to_string(path) {
        Ok(current) if current == content => return Ok(()),
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.to_string()),
    }
    fs::write(path, content).map_err(|e| format!("Cannot write {}: {e}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_keys_include_toolchain_features_and_ignore_order() {
        let a = Dependency {
            name: "serde".into(),
            version: "1".into(),
            features: vec![],
            default_features: true,
        };
        let b = Dependency {
            name: "itertools".into(),
            version: "0.14".into(),
            features: vec![],
            default_features: true,
        };
        let first = environment_key(&[a.clone(), b.clone()], "rustc-a").unwrap();
        assert_eq!(
            first,
            environment_key(&[b.clone(), a.clone()], "rustc-a").unwrap()
        );
        assert_ne!(
            first,
            environment_key(&[a.clone(), b.clone()], "rustc-b").unwrap()
        );
        let mut changed = a;
        changed.features.push("derive".into());
        assert_ne!(first, environment_key(&[changed, b], "rustc-a").unwrap());
    }

    #[test]
    #[ignore = "Runs the installed Rust toolchain"]
    fn executes_all_modes_and_reuses_environment() {
        let temp = tempfile::tempdir().unwrap();
        let mut engine = Engine::new(temp.path().join("cache")).unwrap();
        let output = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let copy = output.clone();
        let sink: Sink =
            std::sync::Arc::new(move |event| copy.lock().unwrap().push_str(&event.text));
        let cancelled = AtomicBool::new(false);
        let mut pad = Pad::default();
        for (mode, code, expected) in [
            (crate::model::Mode::Expression, "6 * 7", "42"),
            (
                crate::model::Mode::Statements,
                "println!(\"statements\");",
                "statements",
            ),
            (
                crate::model::Mode::Program,
                "fn main() { println!(\"program\"); }",
                "program",
            ),
        ] {
            pad.mode = mode;
            pad.code = code.into();
            let result = engine
                .run(
                    &pad,
                    &CachePolicy::default(),
                    false,
                    "test",
                    &cancelled,
                    &sink,
                )
                .unwrap();
            assert_eq!(result.code, Some(0), "{}", output.lock().unwrap());
            assert!(output.lock().unwrap().contains(expected));
            assert_eq!(result.cache.environment_count, 1);
        }
        pad.code = "fn main() { not_valid_rust(); }".into();
        assert_ne!(
            engine
                .run(
                    &pad,
                    &CachePolicy::default(),
                    false,
                    "test",
                    &cancelled,
                    &sink
                )
                .unwrap()
                .code,
            Some(0)
        );
        cancelled.store(true, std::sync::atomic::Ordering::SeqCst);
        assert!(
            engine
                .run(
                    &Pad::default(),
                    &CachePolicy::default(),
                    false,
                    "test",
                    &cancelled,
                    &sink
                )
                .unwrap()
                .cancelled
        );
    }

    #[test]
    #[ignore = "Downloads and builds real crates"]
    fn downloads_prebuilds_and_reuses_real_crates_then_cleans() {
        let temp = tempfile::tempdir().unwrap();
        let mut engine = Engine::new(temp.path().join("cache")).unwrap();
        let output = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let copy = output.clone();
        let sink: Sink =
            std::sync::Arc::new(move |event| copy.lock().unwrap().push_str(&event.text));
        let cancelled = AtomicBool::new(false);
        let policy = CachePolicy::default();
        let mut pad = Pad {
            mode: crate::model::Mode::Statements,
            code: "#[derive(serde::Serialize)]\nstruct Answer { value: u32 }\nprintln!(\"{}\", serde_json::to_string(&Answer { value: 42 })?);".into(),
            dependencies: vec![
                Dependency { name: "serde".into(), version: "1".into(), features: vec!["derive".into()], default_features: true },
                Dependency { name: "serde_json".into(), version: "1".into(), features: vec![], default_features: true },
            ],
            ..Pad::default()
        };
        let built = engine
            .run(&pad, &policy, true, "prebuild", &cancelled, &sink)
            .unwrap();
        assert_eq!(built.code, Some(0), "{}", output.lock().unwrap());
        let root = engine.cache.environment(&built.environment).unwrap();
        let artifact = fs::read_dir(root.join("target").join("debug").join("deps"))
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .find(|path| {
                path.file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with("libserde_json")
                    && path.extension().is_some_and(|ext| ext == "rlib")
            })
            .unwrap();
        let before = fs::metadata(&artifact).unwrap().modified().unwrap();
        let lockfile = fs::read_to_string(root.join("Cargo.lock")).unwrap();
        for id in ["first-pad", "second-pad"] {
            pad.id = id.into();
            let result = engine
                .run(&pad, &policy, false, id, &cancelled, &sink)
                .unwrap();
            assert_eq!(result.code, Some(0), "{}", output.lock().unwrap());
            assert_eq!(result.environment, built.environment);
            assert_eq!(fs::metadata(&artifact).unwrap().modified().unwrap(), before);
            assert_eq!(
                fs::read_to_string(root.join("Cargo.lock")).unwrap(),
                lockfile
            );
            assert_eq!(result.cache.environment_count, 1);
        }
        assert!(output.lock().unwrap().contains("{\"value\":42}"));
        assert!(engine.cache.stats(&policy).unwrap().download_bytes > 0);
        pad.mode = crate::model::Mode::Expression;
        pad.code = "serde_json::Value::".into();
        let deadline = Instant::now() + std::time::Duration::from_secs(90);
        loop {
            let completion = engine.language_request(
                &pad,
                &policy,
                "textDocument/completion",
                0,
                u32::try_from(pad.code.encode_utf16().count()).unwrap(),
            );
            if let Ok(value) = completion {
                let items = value.as_array().or_else(|| value["items"].as_array());
                if items.is_some_and(|items| {
                    items.iter().any(|item| {
                        item["label"]
                            .as_str()
                            .is_some_and(|label| label.starts_with("Null"))
                    })
                }) {
                    break;
                }
            }
            assert!(
                Instant::now() < deadline,
                "Expected completion for the downloaded serde_json crate"
            );
            std::thread::sleep(std::time::Duration::from_millis(500));
        }
        assert_eq!(engine.cleanup(&policy, true).unwrap().environment_count, 0);
        assert!(!root.exists());
        assert!(!engine.cache.cargo_home().join("registry").exists());
    }

    #[test]
    #[ignore = "Starts and cancels a real Rust program"]
    fn cancels_a_running_process_group() {
        let temp = tempfile::tempdir().unwrap();
        let mut engine = Engine::new(temp.path().join("cache")).unwrap();
        let cancelled = std::sync::Arc::new(AtomicBool::new(false));
        let signal = cancelled.clone();
        let sink: Sink = std::sync::Arc::new(move |event| {
            if event.text.contains("child-started") {
                let signal = signal.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(200));
                    signal.store(true, std::sync::atomic::Ordering::SeqCst);
                });
            }
        });
        let pad = Pad {
            mode: crate::model::Mode::Program,
            code: r#"fn main() {
                if !std::env::args().any(|arg| arg == "--child") {
                    let _child = std::process::Command::new(std::env::current_exe().unwrap())
                        .arg("--child").spawn().unwrap();
                    println!("child-started");
                }
                loop { std::thread::sleep(std::time::Duration::from_millis(50)); }
            }"#
            .into(),
            ..Pad::default()
        };
        let start = Instant::now();
        let result = engine
            .run(
                &pad,
                &CachePolicy::default(),
                false,
                "cancel",
                &cancelled,
                &sink,
            )
            .unwrap();
        assert!(result.cancelled);
        assert!(start.elapsed().as_secs() < 15);
    }

    #[test]
    #[ignore = "Requires installed rust-analyzer and rust-src"]
    fn analyzer_provides_completion_hover_and_diagnostics() {
        let temp = tempfile::tempdir().unwrap();
        let mut engine = Engine::new(temp.path().join("cache")).unwrap();
        let policy = CachePolicy::default();
        let mut pad = Pad {
            mode: crate::model::Mode::Statements,
            code: "let message = String::from(\"hello\");\nmessage.".into(),
            ..Pad::default()
        };
        let deadline = Instant::now() + std::time::Duration::from_secs(90);
        loop {
            let completion =
                engine.language_request(&pad, &policy, "textDocument/completion", 1, 8);
            if let Ok(value) = completion {
                let items = value.as_array().or_else(|| value["items"].as_array());
                if items.is_some_and(|items| {
                    items
                        .iter()
                        .any(|item| item["label"].as_str().is_some_and(|s| s.starts_with("len")))
                }) {
                    break;
                }
            }
            assert!(
                Instant::now() < deadline,
                "Expected String::len completion within 90s"
            );
            std::thread::sleep(std::time::Duration::from_millis(500));
        }
        pad.code =
            "let message = String::from(\"hello\");\nprintln!(\"{}\", message.len());".into();
        let hover = engine
            .language_request(&pad, &policy, "textDocument/hover", 0, 6)
            .unwrap();
        assert!(!hover.is_null(), "Expected type information for message");
        pad.code = "let x: u32 = \"not a number\";".into();
        engine.analyze(&pad, &policy).unwrap();
        let deadline = Instant::now() + std::time::Duration::from_secs(30);
        loop {
            let analysis = engine.analyze(&pad, &policy).unwrap();
            if analysis
                .diagnostics
                .as_array()
                .is_some_and(|items| items.iter().any(|item| item["severity"] == 1))
            {
                assert_eq!(analysis.prefix_lines, 1);
                break;
            }
            assert!(
                Instant::now() < deadline,
                "Expected a type mismatch diagnostic"
            );
            std::thread::sleep(std::time::Duration::from_millis(500));
        }
        engine.cleanup(&policy, true).unwrap();
    }
}
