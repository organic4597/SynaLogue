// Embeds whatever fixtures exist, so the crate also builds without them.
use std::{env, fs, path::PathBuf};

fn main() {
    let dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap()).join("../fixtures");
    println!("cargo:rerun-if-changed={}", dir.display());
    println!("cargo:rerun-if-changed={}", dir.join("notes").display());
    let mut notes: Vec<PathBuf> = fs::read_dir(dir.join("notes"))
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "md"))
        .collect();
    notes.sort();
    let mut out = String::from("pub const NOTES: &[&str] = &[\n");
    for p in &notes {
        println!("cargo:rerun-if-changed={}", p.display());
        out += &format!("    include_str!({:?}),\n", p.canonicalize().unwrap());
    }
    out += "];\n";
    let pdf = dir.join("sample.pdf");
    out += &match pdf.canonicalize() {
        Ok(p) => format!("pub const PDF: &[u8] = include_bytes!({p:?});\n"),
        Err(_) => "pub const PDF: &[u8] = b\"%PDF-1.4\\n%%EOF\\n\";\n".into(),
    };
    fs::write(
        PathBuf::from(env::var("OUT_DIR").unwrap()).join("fixtures.rs"),
        out,
    )
    .unwrap();
}
