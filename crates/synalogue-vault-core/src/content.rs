use std::{error::Error, fmt};

pub const MAX_MARKDOWN_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_ATTACHMENT_BYTES: usize = 100 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ContentError {
    TooLarge { limit: usize, actual: usize },
}

impl fmt::Display for ContentError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TooLarge { limit, actual } => {
                write!(f, "file has {actual} bytes; the limit is {limit} bytes")
            }
        }
    }
}

impl Error for ContentError {}

pub fn content_limit(name: &str) -> usize {
    if name
        .rsplit_once('.')
        .is_some_and(|(_, extension)| extension.eq_ignore_ascii_case("md"))
    {
        MAX_MARKDOWN_BYTES
    } else {
        MAX_ATTACHMENT_BYTES
    }
}

pub fn validate_content(name: &str, bytes: &[u8]) -> Result<(), ContentError> {
    let limit = content_limit(name);
    if bytes.len() > limit {
        return Err(ContentError::TooLarge {
            limit,
            actual: bytes.len(),
        });
    }
    Ok(())
}
