use rpad_core::{
    cache::CacheStats,
    engine::{Analysis, Engine, RunResult},
    model::{CachePolicy, Library, Pad, Result},
    process::Sink,
    storage::Store,
};
use serde_json::Value;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use tauri::{Emitter, Manager, State};

struct Shared {
    engine: Arc<Mutex<Engine>>,
    library: Mutex<Library>,
    store: Store,
    cancelled: Arc<AtomicBool>,
    running: Arc<AtomicBool>,
}

impl Shared {
    fn policy(&self) -> Result<CachePolicy> {
        Ok(self
            .library
            .lock()
            .map_err(|e| e.to_string())?
            .cache_policy
            .clone())
    }
}

async fn with_engine<T: Send + 'static>(
    shared: &Shared,
    action: impl FnOnce(&mut Engine) -> Result<T> + Send + 'static,
) -> Result<T> {
    let engine = shared.engine.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut engine = engine.lock().map_err(|e| e.to_string())?;
        action(&mut engine)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn load_library(shared: State<'_, Shared>) -> Result<Library> {
    Ok(shared.library.lock().map_err(|e| e.to_string())?.clone())
}

#[tauri::command]
fn save_library(shared: State<'_, Shared>, library: Library) -> Result<()> {
    let mut current = shared.library.lock().map_err(|e| e.to_string())?;
    shared.store.save(&library)?;
    *current = library;
    Ok(())
}

struct Running(Arc<AtomicBool>);

impl Drop for Running {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

#[tauri::command]
async fn run_pad(
    app: tauri::AppHandle,
    shared: State<'_, Shared>,
    pad: Pad,
    run_id: String,
    prebuild: bool,
) -> Result<RunResult> {
    if shared
        .running
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("A query is already running. Stop it before starting another.".into());
    }
    let _running = Running(shared.running.clone());
    shared.cancelled.store(false, Ordering::SeqCst);
    let cancelled = shared.cancelled.clone();
    let policy = shared.policy()?;
    let sink: Sink = Arc::new(move |event| {
        if let Err(error) = app.emit("rpad-output", event) {
            eprintln!("Cannot deliver query output: {error}");
        }
    });
    with_engine(&shared, move |engine| {
        engine.run(&pad, &policy, prebuild, &run_id, &cancelled, &sink)
    })
    .await
}

#[tauri::command]
async fn stop_run(shared: State<'_, Shared>) -> Result<()> {
    shared.cancelled.store(true, Ordering::SeqCst);
    let running = shared.running.clone();
    tauri::async_runtime::spawn_blocking(move || {
        while running.load(Ordering::SeqCst) {
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn analyze(shared: State<'_, Shared>, pad: Pad) -> Result<Analysis> {
    let policy = shared.policy()?;
    with_engine(&shared, move |engine| engine.analyze(&pad, &policy)).await
}

#[tauri::command]
async fn language_request(
    shared: State<'_, Shared>,
    pad: Pad,
    method: String,
    line: u32,
    character: u32,
) -> Result<Value> {
    let policy = shared.policy()?;
    with_engine(&shared, move |engine| {
        engine.language_request(&pad, &policy, &method, line, character)
    })
    .await
}

#[tauri::command]
async fn cache_stats(shared: State<'_, Shared>) -> Result<CacheStats> {
    let policy = shared.policy()?;
    with_engine(&shared, move |engine| engine.cache.stats(&policy)).await
}

#[tauri::command]
async fn clean_cache(shared: State<'_, Shared>, clear: bool) -> Result<CacheStats> {
    let policy = shared.policy()?;
    with_engine(&shared, move |engine| engine.cleanup(&policy, clear)).await
}

pub fn run() {
    let app = tauri::Builder::default()
        .setup(|app| {
            let mut data_dir = app.path().app_data_dir()?;
            let mut cache_dir = app.path().app_cache_dir()?;
            if cfg!(debug_assertions)
                && let Some(root) = std::env::var_os("RPAD_TEST_ROOT")
            {
                data_dir = std::path::PathBuf::from(&root).join("data");
                cache_dir = std::path::PathBuf::from(root).join("cache");
            }
            let store = Store::new(data_dir)?;
            let library = store.load()?;
            let mut engine = Engine::new(cache_dir)?;
            engine.cleanup(&library.cache_policy, false)?;
            app.manage(Shared {
                engine: Arc::new(Mutex::new(engine)),
                library: Mutex::new(library),
                store,
                cancelled: Arc::new(AtomicBool::new(false)),
                running: Arc::new(AtomicBool::new(false)),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            load_library,
            save_library,
            run_pad,
            stop_run,
            analyze,
            language_request,
            cache_stats,
            clean_cache
        ])
        .build(tauri::generate_context!())
        .expect("Could not start Rpad");
    app.run(|app, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            let shared = app.state::<Shared>();
            shared.cancelled.store(true, Ordering::SeqCst);
            match shared.engine.try_lock() {
                Ok(mut engine) => match shared
                    .policy()
                    .and_then(|policy| engine.cleanup(&policy, false))
                {
                    Ok(_) => {}
                    Err(error) => eprintln!("Cache cleanup on exit failed: {error}"),
                },
                Err(error) => eprintln!(
                    "Work is stopping; exit cache cleanup deferred until next launch: {error}"
                ),
            }
        }
    });
}
