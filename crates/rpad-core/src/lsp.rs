use crate::{
    model::Result,
    process::{command, rust_tool, spawn_group},
};
use command_group::GroupChild;
use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{ChildStdin, Stdio},
    sync::{Arc, Mutex, mpsc},
    thread,
    time::{Duration, Instant},
};

pub struct Analyzer {
    child: GroupChild,
    stdin: Arc<Mutex<ChildStdin>>,
    receiver: mpsc::Receiver<std::result::Result<Value, String>>,
    diagnostics: Arc<Mutex<Value>>,
    next_id: u64,
    pub uri: String,
    pub version: i32,
    text: String,
}

fn send(stdin: &Arc<Mutex<ChildStdin>>, message: &Value) -> Result<()> {
    let bytes = serde_json::to_vec(message).map_err(|e| e.to_string())?;
    let mut stdin = stdin.lock().map_err(|e| e.to_string())?;
    write!(stdin, "Content-Length: {}\r\n\r\n", bytes.len()).map_err(|e| e.to_string())?;
    stdin.write_all(&bytes).map_err(|e| e.to_string())?;
    stdin.flush().map_err(|e| e.to_string())
}

fn read_message(reader: &mut impl BufRead) -> Result<Option<Value>> {
    let mut length = None;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).map_err(|e| e.to_string())? == 0 {
            return Ok(None);
        }
        if line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((name, value)) = line.split_once(':')
            && name.eq_ignore_ascii_case("Content-Length")
        {
            length = Some(value.trim().parse::<usize>().map_err(|e| e.to_string())?);
        }
    }
    let length = length.ok_or("Missing LSP Content-Length")?;
    if length > 32 * 1024 * 1024 {
        return Err("rust-analyzer message exceeded 32 MiB.".into());
    }
    let mut data = vec![0; length];
    reader.read_exact(&mut data).map_err(|e| e.to_string())?;
    serde_json::from_slice(&data)
        .map(Some)
        .map_err(|e| e.to_string())
}

fn same_document(left: &str, right: &str) -> bool {
    #[cfg(windows)]
    {
        left.eq_ignore_ascii_case(right)
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

impl Analyzer {
    pub fn start(root: &Path, cargo_home: &Path) -> Result<Self> {
        let mut command = command(&rust_tool("rust-analyzer", "RPAD_RUST_ANALYZER"));
        command
            .current_dir(root)
            .env("CARGO_HOME", cargo_home)
            .env("CARGO_TARGET_DIR", root.join("target"))
            .env("CARGO", rust_tool("cargo", "RPAD_CARGO"))
            .env("RUSTC", rust_tool("rustc", "RPAD_RUSTC"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = spawn_group(&mut command)
            .map_err(|e| format!("Cannot start rust-analyzer. Install it with `rustup component add rust-analyzer rust-src`: {e}"))?;
        let stdin = Arc::new(Mutex::new(
            child.inner().stdin.take().ok_or("Missing analyzer stdin")?,
        ));
        let stdout = child
            .inner()
            .stdout
            .take()
            .ok_or("Missing analyzer stdout")?;
        let stderr = child
            .inner()
            .stderr
            .take()
            .ok_or("Missing analyzer stderr")?;
        let diagnostics = Arc::new(Mutex::new(json!({})));
        let uri = url::Url::from_file_path(root.join("src").join("main.rs"))
            .map_err(|_| "Cannot convert source path to URI")?
            .to_string();
        let document_uri = uri.clone();
        let (sender, receiver) = mpsc::channel();
        let writer = stdin.clone();
        let latest = diagnostics.clone();
        thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            loop {
                match read_message(&mut reader) {
                    Ok(Some(message)) => {
                        if message["method"] == "textDocument/publishDiagnostics" {
                            if !message["params"]["uri"]
                                .as_str()
                                .is_some_and(|uri| same_document(uri, &document_uri))
                            {
                                continue;
                            }
                            match latest.lock() {
                                Ok(mut latest) => *latest = message["params"].clone(),
                                Err(error) => {
                                    let _ = sender.send(Err(error.to_string()));
                                    break;
                                }
                            }
                        } else if message.get("method").is_some() && message.get("id").is_some() {
                            let result = if message["method"] == "workspace/configuration" {
                                json!(
                                    message["params"]["items"]
                                        .as_array()
                                        .map(|items| vec![Value::Null; items.len()])
                                        .unwrap_or_default()
                                )
                            } else {
                                Value::Null
                            };
                            if let Err(error) = send(
                                &writer,
                                &json!({
                                    "jsonrpc": "2.0", "id": message["id"], "result": result
                                }),
                            ) {
                                let _ = sender.send(Err(error));
                                break;
                            }
                        } else if message.get("id").is_some() && sender.send(Ok(message)).is_err() {
                            break;
                        }
                    }
                    Ok(None) => {
                        let _ = sender.send(Err(
                            "rust-analyzer exited. Check its installation and Rust toolchain."
                                .into(),
                        ));
                        break;
                    }
                    Err(error) => {
                        let _ = sender.send(Err(format!("rust-analyzer protocol error: {error}")));
                        break;
                    }
                }
            }
        });
        thread::spawn(move || {
            for line in BufReader::new(stderr).lines() {
                match line {
                    Ok(line) => eprintln!("[rust-analyzer] {line}"),
                    Err(error) => {
                        eprintln!("[rust-analyzer] stderr read failed: {error}");
                        break;
                    }
                }
            }
        });
        let mut analyzer = Self {
            child,
            stdin,
            receiver,
            diagnostics,
            next_id: 0,
            uri,
            version: 0,
            text: String::new(),
        };
        let root_uri = url::Url::from_directory_path(root).map_err(|_| "Invalid workspace URI")?;
        analyzer.request(
            "initialize",
            json!({
                "processId": std::process::id(),
                "rootUri": root_uri.as_str(),
                "capabilities": {
                    "general": { "positionEncodings": ["utf-16"] },
                    "textDocument": {
                        "completion": { "completionItem": {
                            "snippetSupport": true,
                            "documentationFormat": ["markdown", "plaintext"],
                            "insertReplaceSupport": true
                        }},
                        "hover": { "contentFormat": ["markdown", "plaintext"] },
                        "publishDiagnostics": { "versionSupport": true }
                    }
                },
                "initializationOptions": {
                    "cargo": { "allTargets": false, "buildScripts": { "enable": true } },
                    "checkOnSave": true,
                    "procMacro": { "enable": true },
                    "completion": { "autoimport": { "enable": false } }
                }
            }),
        )?;
        analyzer.notify("initialized", json!({}))?;
        Ok(analyzer)
    }

    pub fn request(&mut self, method: &str, params: Value) -> Result<Value> {
        self.next_id += 1;
        let id = self.next_id;
        send(
            &self.stdin,
            &json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }),
        )?;
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let response = self
                .receiver
                .recv_timeout(remaining)
                .map_err(|e| format!("rust-analyzer {method}: {e}"))??;
            if response["id"] == id {
                if let Some(error) = response.get("error") {
                    return Err(format!("rust-analyzer {method}: {error}"));
                }
                return Ok(response["result"].clone());
            }
            if Instant::now() >= deadline {
                return Err(format!("rust-analyzer {method} timed out."));
            }
        }
    }

    fn notify(&self, method: &str, params: Value) -> Result<()> {
        send(
            &self.stdin,
            &json!({ "jsonrpc": "2.0", "method": method, "params": params }),
        )
    }

    pub fn synchronize(&mut self, text: &str) -> Result<()> {
        if self.version > 0 && self.text == text {
            return Ok(());
        }
        self.version += 1;
        *self.diagnostics.lock().map_err(|e| e.to_string())? = json!({});
        if self.version == 1 {
            self.notify("textDocument/didOpen", json!({
                "textDocument": { "uri": self.uri, "languageId": "rust", "version": self.version, "text": text }
            }))?;
        } else {
            self.notify(
                "textDocument/didChange",
                json!({
                    "textDocument": { "uri": self.uri, "version": self.version },
                    "contentChanges": [{ "text": text }]
                }),
            )?;
        }
        self.notify(
            "textDocument/didSave",
            json!({
                "textDocument": { "uri": self.uri }
            }),
        )?;
        self.text = text.into();
        Ok(())
    }

    pub fn diagnostics(&self) -> Result<Value> {
        let value = self.diagnostics.lock().map_err(|e| e.to_string())?;
        if !value["uri"]
            .as_str()
            .is_some_and(|uri| same_document(uri, &self.uri))
            || value["version"]
                .as_i64()
                .is_some_and(|v| v != i64::from(self.version))
        {
            return Ok(json!([]));
        }
        Ok(value["diagnostics"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .into())
    }
}

impl Drop for Analyzer {
    fn drop(&mut self) {
        if let Err(error) = self.child.kill() {
            eprintln!("Could not stop rust-analyzer: {error}");
        }
        if let Err(error) = self.child.wait() {
            eprintln!("Could not reap rust-analyzer: {error}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_content_length_in_bytes() {
        let value = json!({ "text": "\u{1f980}" });
        let data = serde_json::to_vec(&value).unwrap();
        let mut message = format!("Content-Length: {}\r\n\r\n", data.len()).into_bytes();
        message.extend(data);
        assert_eq!(read_message(&mut &message[..]).unwrap(), Some(value));
    }

    #[test]
    #[cfg(windows)]
    fn matches_analyzer_normalized_windows_uris() {
        assert!(same_document(
            "file:///C:/Users/Example/main.rs",
            "file:///c:/Users/Example/main.rs"
        ));
        assert!(!same_document(
            "file:///C:/Users/Example/main.rs",
            "file:///c:/Users/Example/lib.rs"
        ));
    }
}
