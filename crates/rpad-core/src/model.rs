use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

pub type Result<T> = std::result::Result<T, String>;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Mode {
    Expression,
    Statements,
    Program,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub struct Dependency {
    pub name: String,
    pub version: String,
    #[serde(default)]
    pub features: Vec<String>,
    #[serde(default = "yes")]
    pub default_features: bool,
}

fn yes() -> bool {
    true
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pad {
    pub id: String,
    pub title: String,
    pub mode: Mode,
    pub code: String,
    pub dependencies: Vec<Dependency>,
}

impl Default for Pad {
    fn default() -> Self {
        Self {
            id: "welcome".into(),
            title: "Hello, Rust".into(),
            mode: Mode::Expression,
            code: "(1..=10).filter(|n| n % 2 == 0).collect::<Vec<_>>()".into(),
            dependencies: vec![],
        }
    }
}

impl Pad {
    pub fn validate(&self) -> Result<()> {
        if self.id.is_empty() || self.id.len() > 128 || self.title.len() > 256 {
            return Err(
                "A pad needs an ID (up to 128 characters) and a title up to 256 characters.".into(),
            );
        }
        if self.code.len() > 1024 * 1024 {
            return Err("Pads are limited to 1 MiB of source.".into());
        }
        normalized_dependencies(&self.dependencies)?;
        Ok(())
    }
}

pub fn normalized_dependencies(dependencies: &[Dependency]) -> Result<Vec<Dependency>> {
    let mut names = BTreeSet::new();
    let mut result = dependencies.to_vec();
    if result.len() > 100 {
        return Err("A pad supports at most 100 direct dependencies.".into());
    }
    for dependency in &mut result {
        let name = &dependency.name;
        if name.is_empty()
            || name.len() > 64
            || !name.as_bytes()[0].is_ascii_alphabetic()
            || !name
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
        {
            return Err(format!("Invalid crate name: {name}"));
        }
        if !names.insert(name.replace('-', "_")) {
            return Err(format!("Duplicate crate: {name}"));
        }
        semver::VersionReq::parse(&dependency.version)
            .map_err(|e| format!("Invalid version for {name}: {e}"))?;
        for feature in &dependency.features {
            if feature.is_empty()
                || !feature
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_-+./?".contains(&c))
            {
                return Err(format!("Invalid feature for {name}: {feature}"));
            }
        }
        dependency.features.sort();
        dependency.features.dedup();
    }
    result.sort();
    Ok(result)
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CachePolicy {
    pub max_bytes: u64,
    pub max_age_days: u64,
}

impl Default for CachePolicy {
    fn default() -> Self {
        Self {
            max_bytes: 2 * 1024 * 1024 * 1024,
            max_age_days: 14,
        }
    }
}

impl CachePolicy {
    pub fn validate(&self) -> Result<()> {
        if !(64 * 1024 * 1024..=100 * 1024 * 1024 * 1024).contains(&self.max_bytes)
            || !(1..=365).contains(&self.max_age_days)
        {
            return Err("Cache limits must be 64 MiB–100 GiB and 1–365 days.".into());
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Library {
    pub pads: Vec<Pad>,
    pub cache_policy: CachePolicy,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputEvent {
    pub run_id: String,
    pub stream: String,
    pub text: String,
}

pub struct Source {
    pub text: String,
    pub prefix_lines: u32,
}

pub fn source(pad: &Pad) -> Source {
    match pad.mode {
        Mode::Expression => Source {
            text: format!(
                "fn main() -> Result<(), Box<dyn std::error::Error>> {{\nlet value = {{\n{}\n}};\nprintln!(\"{{:#?}}\", value);\nOk(())\n}}\n",
                pad.code
            ),
            prefix_lines: 2,
        },
        Mode::Statements => Source {
            text: format!(
                "fn main() -> Result<(), Box<dyn std::error::Error>> {{\n{}\nOk(())\n}}\n",
                pad.code
            ),
            prefix_lines: 1,
        },
        Mode::Program => Source {
            text: pad.code.clone(),
            prefix_lines: 0,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_and_canonicalizes_dependencies() {
        let dependency = Dependency {
            name: "serde".into(),
            version: "1".into(),
            features: vec!["derive".into(), "derive".into()],
            default_features: true,
        };
        assert_eq!(
            normalized_dependencies(std::slice::from_ref(&dependency)).unwrap()[0].features,
            ["derive"]
        );
        assert!(normalized_dependencies(&[dependency.clone(), dependency]).is_err());
        assert!(
            normalized_dependencies(&[Dependency {
                name: "../escape".into(),
                version: "1".into(),
                features: vec![],
                default_features: true,
            }])
            .is_err()
        );
    }

    #[test]
    fn wraps_modes_with_known_source_offsets() {
        let mut pad = Pad::default();
        assert_eq!(source(&pad).prefix_lines, 2);
        assert!(source(&pad).text.contains("println!(\"{:#?}\", value)"));
        pad.mode = Mode::Statements;
        assert_eq!(source(&pad).prefix_lines, 1);
        pad.mode = Mode::Program;
        assert_eq!(source(&pad).text, pad.code);
    }
}
