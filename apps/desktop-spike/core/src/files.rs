use std::{
    fs::{self, File},
    io::{Read, Write},
    path::PathBuf,
};

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::{Core, Error, Result, new_id};

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct Stored {
    pub sha256: String,
    pub size: u64,
}

/// Names that stay inside the files folder on both Windows and macOS.
fn valid(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    let device = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.ends_with(|c: char| c.is_ascii_digit()));
    !name.is_empty()
        && name.len() <= 200
        && !name.contains("..")
        && !name.ends_with(['.', ' '])
        && !name
            .chars()
            .any(|c| c.is_control() || r#"/\<>:"|?*"#.contains(c))
        && !device
}

impl Core {
    fn file_path(&self, name: &str) -> Result<PathBuf> {
        if !valid(name) {
            return Err(Error::new(400, "사용할 수 없는 파일 이름입니다."));
        }
        Ok(self.files.join(name))
    }

    /// Streams into a temporary file, then renames, so a partial upload never replaces a file.
    pub fn file_put(&self, name: &str, mut data: impl Read) -> Result<Stored> {
        let path = self.file_path(name)?;
        let tmp = self.tmp.join(new_id());
        let written = (|| -> Result<Stored> {
            let mut file = File::create(&tmp)?;
            let mut hash = Sha256::new();
            let mut size = 0;
            let mut buf = vec![0; 64 * 1024];
            loop {
                let n = data.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                hash.update(&buf[..n]);
                file.write_all(&buf[..n])?;
                size += n as u64;
            }
            file.sync_all()?;
            drop(file);
            fs::rename(&tmp, &path)?;
            Ok(Stored {
                sha256: hash.finalize().iter().map(|b| format!("{b:02x}")).collect(),
                size,
            })
        })();
        if written.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        written
    }

    pub fn file_open(&self, name: &str) -> Result<File> {
        File::open(self.file_path(name)?).map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => Error::new(404, "파일을 찾을 수 없습니다."),
            _ => e.into(),
        })
    }

    pub fn file_get(&self, name: &str) -> Result<Vec<u8>> {
        let mut file = self.file_open(name)?;
        let mut data = Vec::with_capacity(file.metadata()?.len() as usize);
        file.read_to_end(&mut data)?;
        Ok(data)
    }
}
