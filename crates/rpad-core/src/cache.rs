use crate::model::{CachePolicy, Result};
use serde::Serialize;
use std::{
    fs,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheStats {
    pub total_bytes: u64,
    pub environment_count: usize,
    pub download_bytes: u64,
    pub max_bytes: u64,
    pub over_budget: bool,
    pub path: String,
}

pub struct Cache {
    pub root: PathBuf,
}

struct Entry {
    path: PathBuf,
    key: String,
    used: u64,
    bytes: u64,
}

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

pub fn disk_size(path: &Path) -> Result<u64> {
    if !path.exists() {
        return Ok(0);
    }
    let metadata = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if metadata.file_type().is_symlink() {
        return Ok(0);
    }
    if metadata.is_file() {
        return Ok(metadata.len());
    }
    let mut total: u64 = 0;
    for entry in fs::read_dir(path).map_err(|e| e.to_string())? {
        total = total.saturating_add(disk_size(&entry.map_err(|e| e.to_string())?.path())?);
    }
    Ok(total)
}

fn valid_key(key: &str) -> bool {
    key.len() == 32 && key.bytes().all(|c| c.is_ascii_hexdigit())
}

impl Cache {
    pub fn new(root: PathBuf) -> Result<Self> {
        fs::create_dir_all(root.join("env")).map_err(|e| e.to_string())?;
        fs::create_dir_all(root.join("cargo-home")).map_err(|e| e.to_string())?;
        Ok(Self {
            root: dunce::canonicalize(root).map_err(|e| e.to_string())?,
        })
    }

    pub fn cargo_home(&self) -> PathBuf {
        self.root.join("cargo-home")
    }

    pub fn environment(&self, key: &str) -> Result<PathBuf> {
        if !valid_key(key) {
            return Err("Invalid cache environment key.".into());
        }
        Ok(self.root.join("env").join(key))
    }

    pub fn touch(&self, key: &str) -> Result<()> {
        let timestamp = now().to_string();
        fs::write(self.environment(key)?.join(".last-used"), &timestamp)
            .map_err(|e| e.to_string())?;
        fs::write(self.cargo_home().join(".last-used"), timestamp).map_err(|e| e.to_string())
    }

    fn entries(&self) -> Result<Vec<Entry>> {
        let mut entries = vec![];
        for item in fs::read_dir(self.root.join("env")).map_err(|e| e.to_string())? {
            let item = item.map_err(|e| e.to_string())?;
            let key = item.file_name().to_string_lossy().into_owned();
            if item.file_type().map_err(|e| e.to_string())?.is_dir() && valid_key(&key) {
                let path = item.path();
                let used = match fs::read_to_string(path.join(".last-used")) {
                    Ok(value) => value
                        .parse()
                        .map_err(|e| format!("Invalid cache timestamp: {e}"))?,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => 0,
                    Err(error) => return Err(error.to_string()),
                };
                entries.push(Entry {
                    bytes: disk_size(&path)?,
                    path,
                    key,
                    used,
                });
            }
        }
        entries.sort_by_key(|entry| entry.used);
        Ok(entries)
    }

    pub fn stats(&self, policy: &CachePolicy) -> Result<CacheStats> {
        let total_bytes = disk_size(&self.root)?;
        Ok(CacheStats {
            total_bytes,
            environment_count: self.entries()?.len(),
            download_bytes: disk_size(&self.cargo_home())?,
            max_bytes: policy.max_bytes,
            over_budget: total_bytes > policy.max_bytes,
            path: self.root.display().to_string(),
        })
    }

    pub fn prune(
        &self,
        policy: &CachePolicy,
        protected: Option<&str>,
        clear: bool,
    ) -> Result<CacheStats> {
        policy.validate()?;
        let cutoff = now().saturating_sub(policy.max_age_days * 86400);
        let mut total = disk_size(&self.root)?;
        for entry in self.entries()? {
            if Some(entry.key.as_str()) != protected
                && (clear || entry.used < cutoff || total > policy.max_bytes)
            {
                fs::remove_dir_all(&entry.path)
                    .map_err(|e| format!("Could not evict {}: {e}", entry.path.display()))?;
                total = total.saturating_sub(entry.bytes);
            }
        }
        // The analyzer needs registry sources. Never remove downloads while it is alive.
        if protected.is_none() {
            let used = match fs::read_to_string(self.cargo_home().join(".last-used")) {
                Ok(value) => value.parse::<u64>().map_err(|e| e.to_string())?,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => 0,
                Err(error) => return Err(error.to_string()),
            };
            if clear || total > policy.max_bytes || used < cutoff {
                let registry = self.cargo_home().join("registry");
                if registry.exists() {
                    fs::remove_dir_all(&registry)
                        .map_err(|e| format!("Could not remove downloaded crates: {e}"))?;
                }
            }
        }
        self.stats(policy)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evicts_old_environments_but_preserves_active_one_and_saved_data() {
        let temp = tempfile::tempdir().unwrap();
        let cache = Cache::new(temp.path().join("cache")).unwrap();
        let a = "a".repeat(32);
        let b = "b".repeat(32);
        for key in [&a, &b] {
            fs::create_dir_all(cache.environment(key).unwrap()).unwrap();
            fs::write(cache.environment(key).unwrap().join("artifact"), "build").unwrap();
        }
        let saved = temp.path().join("library.json");
        fs::write(&saved, "saved").unwrap();
        cache
            .prune(&CachePolicy::default(), Some(&b), false)
            .unwrap();
        assert!(!cache.environment(&a).unwrap().exists());
        assert!(cache.environment(&b).unwrap().exists());
        cache.prune(&CachePolicy::default(), None, true).unwrap();
        assert_eq!(fs::read_to_string(saved).unwrap(), "saved");
        assert_eq!(
            cache
                .stats(&CachePolicy::default())
                .unwrap()
                .environment_count,
            0
        );
        assert!(cache.environment("../escape").is_err());
    }

    #[test]
    fn quota_evicts_lru_and_reports_protected_working_set() {
        let temp = tempfile::tempdir().unwrap();
        let cache = Cache::new(temp.path().join("cache")).unwrap();
        let a = "a".repeat(32);
        let b = "b".repeat(32);
        for (key, timestamp) in [(&a, now() - 1), (&b, now())] {
            let path = cache.environment(key).unwrap();
            fs::create_dir_all(&path).unwrap();
            fs::File::create(path.join("artifact"))
                .unwrap()
                .set_len(70 * 1024 * 1024)
                .unwrap();
            fs::write(path.join(".last-used"), timestamp.to_string()).unwrap();
        }
        let policy = CachePolicy {
            max_bytes: 64 * 1024 * 1024,
            max_age_days: 14,
        };
        let stats = cache.prune(&policy, Some(&b), false).unwrap();
        assert!(stats.over_budget);
        assert!(!cache.environment(&a).unwrap().exists());
        assert!(cache.environment(&b).unwrap().exists());
        assert!(!cache.prune(&policy, None, false).unwrap().over_budget);
    }

    #[test]
    fn protects_registry_sources_until_analyzer_is_stopped() {
        let temp = tempfile::tempdir().unwrap();
        let cache = Cache::new(temp.path().join("cache")).unwrap();
        let key = "a".repeat(32);
        fs::create_dir_all(cache.environment(&key).unwrap()).unwrap();
        cache.touch(&key).unwrap();
        let registry = cache.cargo_home().join("registry");
        fs::create_dir_all(&registry).unwrap();
        fs::File::create(registry.join("download"))
            .unwrap()
            .set_len(70 * 1024 * 1024)
            .unwrap();
        let policy = CachePolicy {
            max_bytes: 64 * 1024 * 1024,
            max_age_days: 14,
        };
        assert!(cache.prune(&policy, Some(&key), false).unwrap().over_budget);
        assert!(registry.exists());
        assert!(!cache.prune(&policy, None, false).unwrap().over_budget);
        assert!(!registry.exists());
    }
}
