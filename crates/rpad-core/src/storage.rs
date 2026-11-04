use crate::model::{Library, Pad, Result};
use std::{fs, io::Write, path::PathBuf};

pub struct Store {
    path: PathBuf,
}

impl Store {
    pub fn new(directory: PathBuf) -> Result<Self> {
        fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
        Ok(Self {
            path: directory.join("library.json"),
        })
    }

    pub fn load(&self) -> Result<Library> {
        match fs::read(&self.path) {
            Ok(data) => serde_json::from_slice(&data)
                .map_err(|e| format!("Cannot read your saved library (file left untouched): {e}")),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Library {
                pads: vec![Pad::default()],
                ..Library::default()
            }),
            Err(error) => Err(format!("Cannot open your saved library: {error}")),
        }
    }

    pub fn save(&self, library: &Library) -> Result<()> {
        library.cache_policy.validate()?;
        let mut ids = std::collections::BTreeSet::new();
        for pad in &library.pads {
            pad.validate()?;
            if !ids.insert(&pad.id) {
                return Err("Pad IDs must be unique.".into());
            }
        }
        let parent = self.path.parent().ok_or("Invalid library path")?;
        let mut temporary = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
        temporary
            .write_all(&serde_json::to_vec_pretty(library).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
        temporary.as_file().sync_all().map_err(|e| e.to_string())?;
        temporary
            .persist(&self.path)
            .map_err(|e| format!("Cannot save your library: {e}"))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saves_atomically_and_does_not_replace_corrupt_data_with_defaults() {
        let temp = tempfile::tempdir().unwrap();
        let store = Store::new(temp.path().to_path_buf()).unwrap();
        let mut library = store.load().unwrap();
        store.save(&library).unwrap();
        library.pads[0].title = "Renamed".into();
        store.save(&library).unwrap();
        assert_eq!(store.load().unwrap().pads[0].title, "Renamed");
        fs::write(&store.path, "corrupt").unwrap();
        assert!(store.load().is_err());
        assert_eq!(fs::read_to_string(&store.path).unwrap(), "corrupt");
    }
}
