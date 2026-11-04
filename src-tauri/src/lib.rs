pub mod cache;
pub mod engine;
pub mod lsp;
pub mod model;
pub mod process;
pub mod storage;

#[cfg(feature = "desktop")]
mod desktop;

#[cfg(feature = "desktop")]
pub use desktop::run;
