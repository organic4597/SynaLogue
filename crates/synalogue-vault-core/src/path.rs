use std::{error::Error, fmt};

pub const MAX_NAME_BYTES: usize = 255;
const MAX_PATH_BYTES: usize = 4096;
const MAX_PATH_DEPTH: usize = 64;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct VaultPath(String);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PathError {
    InvalidName,
    ExcludedPath,
    NameTooLong,
    PathTooLong,
    TooDeep,
}

impl fmt::Display for PathError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::InvalidName => "expected an exact, safe relative path segment",
            Self::ExcludedPath => "vault configuration and trash paths are excluded",
            Self::NameTooLong => "a vault name exceeds 255 UTF-8 bytes",
            Self::PathTooLong => "a vault path exceeds 4096 UTF-8 bytes",
            Self::TooDeep => "a vault path exceeds 64 segments",
        })
    }
}

impl Error for PathError {}

pub fn validate_name(name: &str) -> Result<(), PathError> {
    let bytes = name.as_bytes();
    let drive_prefix = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    if name.is_empty()
        || matches!(name, "." | "..")
        || name.contains(['/', '\\'])
        || name.chars().any(char::is_control)
        || drive_prefix
    {
        return Err(PathError::InvalidName);
    }
    if name.len() > MAX_NAME_BYTES {
        return Err(PathError::NameTooLong);
    }
    if name.eq_ignore_ascii_case(".obsidian") || name.eq_ignore_ascii_case(".trash") {
        return Err(PathError::ExcludedPath);
    }
    Ok(())
}

impl VaultPath {
    pub fn parse(raw: &str) -> Result<Self, PathError> {
        if raw.len() > MAX_PATH_BYTES {
            return Err(PathError::PathTooLong);
        }
        for (index, segment) in raw.split('/').enumerate() {
            if index >= MAX_PATH_DEPTH {
                return Err(PathError::TooDeep);
            }
            validate_name(segment)?;
        }
        Ok(Self(raw.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}
