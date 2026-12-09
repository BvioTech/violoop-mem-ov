//! Plugins module
//!
//! This module contains all built-in filesystem plugins.

pub mod kvfs;
pub mod localfs;
pub mod memfs;
pub mod queuefs;
pub mod serverinfofs;
pub mod sqlfs;

pub use kvfs::{KVFSPlugin, KVFileSystem};
pub use localfs::{LocalFSPlugin, LocalFileSystem};
pub use memfs::{MemFSPlugin, MemFileSystem};
pub use queuefs::{QueueFSPlugin, QueueFileSystem};
pub use serverinfofs::{ServerInfoFSPlugin, ServerInfoFileSystem};
pub use sqlfs::{SQLFSPlugin, SQLFileSystem};
