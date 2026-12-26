//! Upload allow-list: the extension picks the type and the bytes must agree.
//! ZIP containers are walked and inflated to a sink to prove their declared
//! sizes; nothing is ever written to disk.

use std::collections::HashSet;
use std::io::Read;

use flate2::read::DeflateDecoder;

const MAX_ZIP_ENTRIES: usize = 10_000;
const MAX_ZIP_TOTAL_BYTES: u64 = 512 * 1024 * 1024;
const MAX_INSPECTED_BYTES: u64 = 4 * 1024 * 1024;

pub(super) fn extension(name: &str) -> Option<String> {
    let (stem, ext) = name.rsplit_once('.')?;
    (!stem.is_empty()).then(|| ext.to_ascii_lowercase())
}

pub(super) fn content_type_for(ext: &str) -> Option<&'static str> {
    Some(match ext {
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "hwp" => "application/x-hwp",
        "hwpx" => "application/hwp+zip",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        _ => return None,
    })
}

/// True when `data` really is what `ext` claims to be.
pub(super) fn content_matches(ext: &str, data: &[u8]) -> bool {
    match ext {
        "pdf" => data.starts_with(b"%PDF-"),
        "png" => data.starts_with(b"\x89PNG\r\n\x1a\n"),
        "jpg" | "jpeg" => data.starts_with(b"\xff\xd8\xff"),
        "gif" => data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a"),
        "webp" => data.starts_with(b"RIFF") && data.get(8..12) == Some(b"WEBP"),
        "hwp" => is_hwp5(data),
        "docx" => is_container(data, "word/document.xml"),
        "xlsx" => is_container(data, "xl/workbook.xml"),
        "pptx" => is_container(data, "ppt/presentation.xml"),
        "hwpx" => is_container(data, "Contents/content.hpf"),
        _ => false,
    }
}

// HWP 5 is an OLE compound file, as are legacy Office documents and MSI
// installers, so the signature of its FileHeader stream is what identifies it.
fn is_hwp5(data: &[u8]) -> bool {
    let Ok(mut file) = cfb::CompoundFile::open(std::io::Cursor::new(data)) else {
        return false;
    };
    let Ok(mut header) = file.open_stream("/FileHeader") else {
        return false;
    };
    let mut signature = [0u8; 17];
    header.read_exact(&mut signature).is_ok() && &signature == b"HWP Document File"
}

struct Entry<'a> {
    name: &'a str,
    method: u16,
    compressed: &'a [u8],
    size: u64,
}

impl Entry<'_> {
    fn reader(&self) -> Box<dyn Read + '_> {
        if self.method == 8 {
            Box::new(DeflateDecoder::new(self.compressed))
        } else {
            Box::new(self.compressed)
        }
    }

    fn contents(&self) -> Option<Vec<u8>> {
        if self.size > MAX_INSPECTED_BYTES {
            return None;
        }
        let mut out = Vec::new();
        self.reader().take(self.size).read_to_end(&mut out).ok()?;
        Some(out)
    }
}

fn le16(data: &[u8], at: usize) -> Option<usize> {
    Some(u16::from_le_bytes(data.get(at..at + 2)?.try_into().ok()?).into())
}

fn le32(data: &[u8], at: usize) -> Option<usize> {
    usize::try_from(u32::from_le_bytes(data.get(at..at + 4)?.try_into().ok()?)).ok()
}

/// Strict central-directory walk: no prepended or trailing bytes, ZIP64,
/// encryption, duplicate names or unsafe paths.
fn zip_entries(data: &[u8]) -> Option<Vec<Entry<'_>>> {
    if !data.starts_with(b"PK\x03\x04") {
        return None;
    }
    let last = data.len().checked_sub(22)?;
    let end = (last.saturating_sub(0xffff)..=last).rev().find(|&at| {
        data[at..].starts_with(b"PK\x05\x06") && le16(data, at + 20) == Some(data.len() - at - 22)
    })?;
    let count = le16(data, end + 10)?;
    let start = le32(data, end + 16)?;
    if count > MAX_ZIP_ENTRIES || start.checked_add(le32(data, end + 12)?) != Some(end) {
        return None;
    }
    let mut at = start;
    let mut total = 0u64;
    let mut names = HashSet::new();
    let mut entries = Vec::with_capacity(count);
    for _ in 0..count {
        if !data.get(at..)?.starts_with(b"PK\x01\x02") || le16(data, at + 8)? & 1 != 0 {
            return None;
        }
        let method = u16::try_from(le16(data, at + 10)?).ok()?;
        let compressed_len = le32(data, at + 20)?;
        let size = le32(data, at + 24)? as u64;
        let name_len = le16(data, at + 28)?;
        let name = std::str::from_utf8(data.get(at + 46..at + 46 + name_len)?).ok()?;
        let local = le32(data, at + 42)?;
        total = total.checked_add(size)?;
        if !matches!(method, 0 | 8)
            || total > MAX_ZIP_TOTAL_BYTES
            || name.starts_with('/')
            || name.contains(['\\', '\0'])
            || name.split('/').any(|part| part == "..")
            || !names.insert(name.to_ascii_lowercase())
            || !data.get(local..)?.starts_with(b"PK\x03\x04")
        {
            return None;
        }
        let body = local.checked_add(30 + le16(data, local + 26)? + le16(data, local + 28)?)?;
        let compressed = data.get(body..body.checked_add(compressed_len)?)?;
        if body + compressed_len > start {
            return None;
        }
        entries.push(Entry {
            name,
            method,
            compressed,
            size,
        });
        at += 46 + name_len + le16(data, at + 30)? + le16(data, at + 32)?;
    }
    (at == end).then_some(entries)
}

fn is_container(data: &[u8], main_part: &str) -> bool {
    let Some(entries) = zip_entries(data) else {
        return false;
    };
    let find = |name: &str| entries.iter().find(|e| e.name == name);
    if find(main_part).is_none() {
        return false;
    }
    if entries.iter().any(|e| {
        let name = e.name.to_ascii_lowercase();
        name.ends_with("vbaproject.bin") || name.starts_with("xl/macrosheets/")
    }) {
        return false;
    }
    if main_part.starts_with("Contents/") {
        if find("mimetype")
            .and_then(Entry::contents)
            .is_none_or(|m| m.trim_ascii() != b"application/hwp+zip")
        {
            return false;
        }
    } else {
        // A macro part can be given any file name; its declared type cannot lie.
        let Some(types) = find("[Content_Types].xml").and_then(Entry::contents) else {
            return false;
        };
        let types = String::from_utf8_lossy(&types).to_ascii_lowercase();
        if types.contains("macroenabled") || types.contains("vbaproject") {
            return false;
        }
    }
    // Declared sizes are bounded above; inflate to prove they are not lies.
    entries.iter().all(|e| {
        std::io::copy(&mut e.reader().take(e.size + 1), &mut std::io::sink())
            .is_ok_and(|read| read == e.size)
    })
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use flate2::{Compression, write::DeflateEncoder};
    use std::io::Write;

    /// Minimal deflated ZIP. `lie` overrides every declared uncompressed size.
    fn zip(files: &[(&str, &[u8])], lie: Option<u32>) -> Vec<u8> {
        let (mut out, mut central) = (Vec::new(), Vec::new());
        for (name, body) in files {
            let mut enc = DeflateEncoder::new(Vec::new(), Compression::default());
            enc.write_all(body).unwrap();
            let packed = enc.finish().unwrap();
            let size = lie.unwrap_or(body.len() as u32);
            let mut fields = vec![20, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0];
            fields.extend((packed.len() as u32).to_le_bytes());
            fields.extend(size.to_le_bytes());
            fields.extend((name.len() as u16).to_le_bytes());
            fields.extend([0, 0]);
            let offset = out.len() as u32;
            out.extend(b"PK\x03\x04");
            out.extend(&fields);
            out.extend(name.as_bytes());
            out.extend(&packed);
            central.extend(b"PK\x01\x02\x14\x00");
            central.extend(&fields);
            central.extend([0; 10]);
            central.extend(offset.to_le_bytes());
            central.extend(name.as_bytes());
        }
        let start = out.len() as u32;
        out.extend(&central);
        out.extend(b"PK\x05\x06\0\0\0\0");
        out.extend((files.len() as u16).to_le_bytes());
        out.extend((files.len() as u16).to_le_bytes());
        out.extend((central.len() as u32).to_le_bytes());
        out.extend(start.to_le_bytes());
        out.extend([0, 0]);
        out
    }

    const TYPES: (&str, &[u8]) = ("[Content_Types].xml", b"<Types/>");

    #[test]
    fn accepts_each_allowed_type() {
        for (ext, head) in [
            ("pdf", &b"%PDF-1.7\n"[..]),
            ("png", b"\x89PNG\r\n\x1a\n"),
            ("jpg", b"\xff\xd8\xff\xe0"),
            ("jpeg", b"\xff\xd8\xff\xe1"),
            ("gif", b"GIF89a"),
            ("webp", b"RIFF\0\0\0\0WEBP"),
        ] {
            assert!(content_matches(ext, head), "{ext}");
        }
        for (ext, part) in [
            ("docx", "word/document.xml"),
            ("xlsx", "xl/workbook.xml"),
            ("pptx", "ppt/presentation.xml"),
        ] {
            assert!(content_matches(ext, &zip(&[TYPES, (part, b"<x/>")], None)));
        }
        let hwpx = zip(
            &[
                ("mimetype", b"application/hwp+zip"),
                ("Contents/content.hpf", b"<x/>"),
                ("Scripts/headerScripts", b""),
            ],
            None,
        );
        assert!(content_matches("hwpx", &hwpx));
        assert!(content_matches("hwp", &ole(b"HWP Document File")));
    }

    fn ole(header: &[u8]) -> Vec<u8> {
        let mut file = cfb::CompoundFile::create(std::io::Cursor::new(Vec::new())).unwrap();
        file.create_stream("/FileHeader")
            .unwrap()
            .write_all(header)
            .unwrap();
        file.flush().unwrap();
        file.into_inner().into_inner()
    }

    #[test]
    fn rejects_disguised_and_dangerous_content() {
        assert!(!content_matches("pdf", b"MZ\x90\0"));
        assert!(!content_matches("png", b"<svg onload=alert(1)>"));
        assert!(!content_matches("hwp", &ole(b"Windows Installer")));
        assert!(!content_matches("hwp", b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"));
        let doc: (&str, &[u8]) = ("word/document.xml", b"<x/>");
        let plain = zip(&[TYPES, doc], None);
        assert!(!content_matches("xlsx", &plain));
        assert!(!content_matches("docx", &zip(&[doc], None)));
        for extra in ["word/vbaProject.bin", "word/VBAPROJECT.BIN", "../evil"] {
            let bytes = zip(&[TYPES, doc, (extra, b"x")], None);
            assert!(!content_matches("docx", &bytes), "{extra}");
        }
        let macros: (&str, &[u8]) = (
            "[Content_Types].xml",
            b"<Override ContentType=\"application/vnd.ms-office.vbaProject\"/>",
        );
        assert!(!content_matches("docx", &zip(&[macros, doc], None)));
        assert!(!content_matches("docx", &zip(&[TYPES, doc, doc], None)));
        let mut prefixed = b"PK\x03\x04junk".to_vec();
        prefixed.extend(&plain);
        assert!(!content_matches("docx", &prefixed));
    }

    #[test]
    fn rejects_zip_bombs() {
        let files: &[(&str, &[u8])] = &[TYPES, ("word/document.xml", b"<x/>")];
        // Declared total over the cap, and declared size smaller than the truth.
        assert!(!content_matches("docx", &zip(files, Some(400_000_000))));
        assert!(!content_matches("docx", &zip(files, Some(1))));
        let many: Vec<String> = (0..=MAX_ZIP_ENTRIES).map(|i| format!("f{i}")).collect();
        let mut files: Vec<(&str, &[u8])> = many.iter().map(|n| (n.as_str(), &b""[..])).collect();
        files.push(TYPES);
        files.push(("word/document.xml", b""));
        assert!(!content_matches("docx", &zip(&files, None)));
    }
}
