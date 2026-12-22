use synalogue_vault_core::{
    ContentError, MAX_ATTACHMENT_BYTES, MAX_MARKDOWN_BYTES, content_limit, validate_content,
};

#[test]
fn markdown_limit_is_bytes_and_includes_the_exact_boundary() {
    assert_eq!(MAX_MARKDOWN_BYTES, 16_777_216);
    let mut bytes = vec![b'x'; 16_777_216];
    assert!(validate_content("원문.MD", &bytes).is_ok());
    bytes.push(b'x');
    assert_eq!(
        validate_content("원문.md", &bytes),
        Err(ContentError::TooLarge {
            limit: 16_777_216,
            actual: 16_777_217,
        })
    );
}

#[test]
fn attachment_limit_is_bytes_and_includes_the_exact_boundary() {
    assert_eq!(MAX_ATTACHMENT_BYTES, 104_857_600);
    let mut bytes = vec![0; 104_857_600];
    assert!(validate_content("attachment.pdf", &bytes).is_ok());
    bytes.push(255);
    assert_eq!(
        validate_content("attachment.pdf", &bytes),
        Err(ContentError::TooLarge {
            limit: 104_857_600,
            actual: 104_857_601,
        })
    );
}

#[test]
fn exposes_the_bound_before_reading_without_decoding_content() {
    assert_eq!(content_limit("readme.md"), 16_777_216);
    assert_eq!(content_limit("readme.MD"), 16_777_216);
    assert_eq!(content_limit("readme.md.png"), 104_857_600);
    assert_eq!(content_limit("README"), 104_857_600);
    assert!(validate_content("empty.md", b"").is_ok());
    assert!(validate_content("opaque.md", b"\xef\xbb\xbf---\r\n\x00\xff").is_ok());
    assert!(validate_content("opaque.bin", b"\x00\xff").is_ok());
}
