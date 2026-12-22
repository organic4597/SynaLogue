//! Portable rules shared by SynaLogue servers and applications.

mod content;
mod path;

pub use content::{
    ContentError, MAX_ATTACHMENT_BYTES, MAX_MARKDOWN_BYTES, content_limit, validate_content,
};
pub use path::{MAX_NAME_BYTES, PathError, VaultPath, validate_name};
