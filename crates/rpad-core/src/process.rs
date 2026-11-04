use crate::model::{OutputEvent, Result};
use command_group::{CommandGroup, GroupChild};
use std::{
    io::Read,
    process::{Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::Duration,
};

pub type Sink = Arc<dyn Fn(OutputEvent) + Send + Sync>;
const OUTPUT_LIMIT: usize = 4 * 1024 * 1024;

pub fn command(program: &str) -> Command {
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    command
}

pub fn rust_tool(name: &str, override_name: &str) -> String {
    if let Ok(path) = std::env::var(override_name) {
        return path;
    }
    // Resolve real binaries together instead of mixing competing PATH shims.
    match command("rustup").args(["which", name]).output() {
        Ok(output) if output.status.success() => {
            String::from_utf8_lossy(&output.stdout).trim().into()
        }
        Ok(output) => {
            eprintln!(
                "rustup could not resolve {name}; using PATH: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            name.into()
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => name.into(),
        Err(error) => {
            eprintln!("Could not run rustup to resolve {name}; using PATH: {error}");
            name.into()
        }
    }
}

pub fn spawn_group(command: &mut Command) -> std::io::Result<GroupChild> {
    let mut group = command.group();
    #[cfg(windows)]
    group.kill_on_drop(true).creation_flags(0x08000000);
    group.spawn()
}

pub struct ProcessResult {
    pub code: Option<i32>,
    pub cancelled: bool,
}

pub fn execute(
    mut command: Command,
    cancelled: &AtomicBool,
    run_id: &str,
    sink: &Sink,
) -> Result<ProcessResult> {
    if cancelled.load(Ordering::SeqCst) {
        return Ok(ProcessResult {
            code: None,
            cancelled: true,
        });
    }
    let mut child = spawn_group(
        command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped()),
    )
    .map_err(|e| format!("Could not start process: {e}"))?;
    let stdout = child
        .inner()
        .stdout
        .take()
        .ok_or("Missing process stdout")?;
    let stderr = child
        .inner()
        .stderr
        .take()
        .ok_or("Missing process stderr")?;
    let readers = [
        read_output(stdout, "stdout", run_id, sink.clone()),
        read_output(stderr, "stderr", run_id, sink.clone()),
    ];
    let status = loop {
        if cancelled.load(Ordering::SeqCst) {
            child
                .kill()
                .map_err(|e| format!("Could not stop process group: {e}"))?;
            break child.wait().map_err(|e| e.to_string())?;
        }
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            if let Err(error) = child.kill()
                && error.kind() != std::io::ErrorKind::InvalidInput
                && error.kind() != std::io::ErrorKind::NotFound
            {
                sink(OutputEvent {
                    run_id: run_id.into(),
                    stream: "system".into(),
                    text: format!("Process cleanup: {error}\n"),
                });
            }
            break status;
        }
        thread::sleep(Duration::from_millis(25));
    };
    for reader in readers {
        reader.join().map_err(|_| "Output reader panicked")??;
    }
    Ok(ProcessResult {
        code: status.code(),
        cancelled: cancelled.load(Ordering::SeqCst),
    })
}

fn read_output(
    mut reader: impl Read + Send + 'static,
    stream: &'static str,
    run_id: &str,
    sink: Sink,
) -> thread::JoinHandle<Result<()>> {
    let run_id = run_id.to_owned();
    thread::spawn(move || {
        let mut buffer = [0; 8192];
        let mut total: usize = 0;
        let mut pending = Vec::new();
        loop {
            let count = reader
                .read(&mut buffer)
                .map_err(|e| format!("Output read failed: {e}"))?;
            if count == 0 {
                if !pending.is_empty() {
                    sink(OutputEvent {
                        run_id: run_id.clone(),
                        stream: stream.into(),
                        text: String::from_utf8_lossy(&pending).into_owned(),
                    });
                }
                return Ok(());
            }
            let allowed = count.min(OUTPUT_LIMIT.saturating_sub(total));
            if allowed > 0 {
                pending.extend_from_slice(&buffer[..allowed]);
                let valid = match std::str::from_utf8(&pending) {
                    Ok(_) => pending.len(),
                    Err(error) if error.error_len().is_none() => error.valid_up_to(),
                    Err(_) => pending.len(),
                };
                if valid > 0 {
                    sink(OutputEvent {
                        run_id: run_id.clone(),
                        stream: stream.into(),
                        text: String::from_utf8_lossy(&pending[..valid]).into_owned(),
                    });
                    pending.drain(..valid);
                }
            }
            if total <= OUTPUT_LIMIT && total.saturating_add(count) > OUTPUT_LIMIT {
                sink(OutputEvent {
                    run_id: run_id.clone(),
                    stream: "system".into(),
                    text: format!(
                        "\n[{stream} truncated at 4 MiB; further output is discarded.]\n"
                    ),
                });
            }
            total = total.saturating_add(count);
        }
    })
}
