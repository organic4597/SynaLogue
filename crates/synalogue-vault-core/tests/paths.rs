use synalogue_vault_core::{MAX_NAME_BYTES, PathError, VaultPath, validate_name};

#[test]
fn preserves_exact_case_unicode_spaces_and_punctuation() {
    for raw in [
        "01-프로젝트/회의록.md",
        "Folder/ReadMe.MD",
        "Folder/re\u{301}sume\u{301}.md",
        "Folder/résumé.md",
        " folder /Meeting: notes .md ",
        "folder/CON",
    ] {
        assert_eq!(VaultPath::parse(raw).unwrap().as_str(), raw);
    }
    assert_ne!(
        VaultPath::parse("Folder/ReadMe.md").unwrap(),
        VaultPath::parse("folder/readme.md").unwrap()
    );
    assert_ne!(
        VaultPath::parse("re\u{301}sume\u{301}.md").unwrap(),
        VaultPath::parse("résumé.md").unwrap()
    );
}

#[test]
fn rejects_ambiguous_or_unsafe_relative_paths() {
    for raw in [
        "",
        "/absolute.md",
        "//server/share",
        "C:/note.md",
        "C:note.md",
        "folder/C:note.md",
        "\\\\server\\share",
        "folder\\note.md",
        "folder//note.md",
        "folder/note.md/",
        ".",
        "..",
        "./note.md",
        "../note.md",
        "folder/../note.md",
        "folder/./note.md",
        ".obsidian/config.json",
        "Folder/.OBSIDIAN/config.json",
        ".trash/old.md",
        "folder/.TRASH/old.md",
        "folder/\0note.md",
        "folder/\nnote.md",
        "folder/\u{7f}note.md",
        "folder/\u{85}note.md",
    ] {
        assert!(VaultPath::parse(raw).is_err(), "accepted {raw:?}");
    }
}

#[test]
fn names_are_single_exact_segments_with_a_byte_limit() {
    assert_eq!(MAX_NAME_BYTES, 255);
    assert!(validate_name(&"a".repeat(255)).is_ok());
    assert!(validate_name(&"a".repeat(256)).is_err());
    assert!(validate_name(&"한".repeat(85)).is_ok());
    assert!(validate_name(&"한".repeat(86)).is_err());
    assert!(validate_name(" note.md ").is_ok());
    for raw in ["", ".", "..", "a/b", "a\\b", "C:", "C:x", ".ObSiDiAn"] {
        assert!(validate_name(raw).is_err(), "accepted {raw:?}");
    }
}

#[test]
fn bounds_path_depth_and_total_utf8_bytes() {
    let exactly_4096 = format!(
        "{}/{}",
        std::iter::repeat_n("a".repeat(255), 15)
            .collect::<Vec<_>>()
            .join("/"),
        "b".repeat(256 - 1)
    );
    // 16 * 255-byte names + 15 separators = 4095 bytes.
    assert_eq!(exactly_4096.len(), 4095);
    let exactly_4096 = format!("a/{}", exactly_4096.replacen("aa", "a", 1));
    assert_eq!(exactly_4096.len(), 4096);
    assert!(VaultPath::parse(&exactly_4096).is_ok());
    assert!(matches!(
        VaultPath::parse(&format!("{exactly_4096}/x")),
        Err(PathError::PathTooLong)
    ));
    let depth64 = std::iter::repeat_n("a", 64).collect::<Vec<_>>().join("/");
    assert!(VaultPath::parse(&depth64).is_ok());
    assert!(matches!(
        VaultPath::parse(&format!("{depth64}/a")),
        Err(PathError::TooDeep)
    ));
}
