//! The server's private key and login secret. They live in files only the
//! service user can read, outside the database and therefore outside its dumps.

use std::fs;
use std::io::{self, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt, chown};
use std::path::{Path, PathBuf};

use argon2::password_hash::rand_core::{OsRng, RngCore};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ed25519_dalek::SigningKey;

const DEFAULT_DIR: &str = "/home1/synalogue/data/central";
pub(crate) const KEY: &str = "server.key";
/// The key a rotation or recovery is moving to.
pub(crate) const NEXT_KEY: &str = "server.key.next";
pub(crate) const SECRET: &str = "client.secret";

#[derive(Clone)]
pub(crate) struct Files {
    dir: PathBuf,
}

impl Files {
    pub(crate) fn from_env() -> Self {
        let dir = std::env::var("SYNALOGUE_CENTRAL_DIR")
            .ok()
            .filter(|d| !d.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_DIR.to_string());
        Self { dir: dir.into() }
    }

    pub(crate) fn dir(&self) -> &Path {
        &self.dir
    }

    fn read(&self, name: &str) -> io::Result<Option<String>> {
        match fs::read_to_string(self.dir.join(name)) {
            Ok(text) => Ok(Some(text.trim().to_string()).filter(|t| !t.is_empty())),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// Replace a file in one step, mode 0600, owned like the folder it is in,
    /// so that a command run as root still leaves it readable to the service.
    fn write(&self, name: &str, text: &str) -> io::Result<()> {
        let existed = self.dir.is_dir();
        fs::create_dir_all(&self.dir)?;
        if !existed {
            fs::set_permissions(&self.dir, fs::Permissions::from_mode(0o700))?;
            if let Some(parent) = self.dir.parent().filter(|p| !p.as_os_str().is_empty()) {
                give_to_owner_of(&self.dir, parent)?;
            }
        }
        let tmp = self.dir.join(format!(".{name}.tmp"));
        let _ = fs::remove_file(&tmp);
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)?;
        file.write_all(text.as_bytes())?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        give_to_owner_of(&tmp, &self.dir)?;
        fs::rename(&tmp, self.dir.join(name))
    }

    pub(crate) fn key(&self, name: &str) -> io::Result<Option<SigningKey>> {
        let Some(text) = self.read(name)? else {
            return Ok(None);
        };
        let seed: [u8; 32] = URL_SAFE_NO_PAD
            .decode(text)
            .ok()
            .and_then(|b| b.try_into().ok())
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "damaged key file"))?;
        Ok(Some(SigningKey::from_bytes(&seed)))
    }

    /// The key in `name`, making one if there is none.
    pub(crate) fn key_or_new(&self, name: &str) -> io::Result<SigningKey> {
        if let Some(key) = self.key(name)? {
            return Ok(key);
        }
        let mut seed = [0u8; 32];
        OsRng.fill_bytes(&mut seed);
        self.write(name, &URL_SAFE_NO_PAD.encode(seed))?;
        Ok(SigningKey::from_bytes(&seed))
    }

    /// The new key becomes the server's key.
    pub(crate) fn promote_next_key(&self) -> io::Result<()> {
        fs::rename(self.dir.join(NEXT_KEY), self.dir.join(KEY))
    }

    pub(crate) fn secret(&self) -> io::Result<Option<String>> {
        self.read(SECRET)
    }

    pub(crate) fn set_secret(&self, secret: &str) -> io::Result<()> {
        self.write(SECRET, secret)
    }

    pub(crate) fn remove(&self, name: &str) -> io::Result<()> {
        match fs::remove_file(self.dir.join(name)) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }
}

fn give_to_owner_of(path: &Path, like: &Path) -> io::Result<()> {
    let wanted = fs::metadata(like)?;
    let now = fs::metadata(path)?;
    if (now.uid(), now.gid()) == (wanted.uid(), wanted.gid()) {
        return Ok(());
    }
    match chown(path, Some(wanted.uid()), Some(wanted.gid())) {
        // A different user's folder and no right to hand the file over.
        Err(e) if now.uid() != wanted.uid() => Err(io::Error::new(
            e.kind(),
            "the folder belongs to another user; run this command as the service user",
        )),
        _ => Ok(()),
    }
}
