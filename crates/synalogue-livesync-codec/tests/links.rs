use synalogue_livesync_codec::{
    LinkResolution, parse_wiki_links, resolve_subpath_excerpt, resolve_wiki_target,
    rewrite_links_for_rename,
};
use synalogue_vault_core::VaultPath;

#[test]
fn parses_and_resolves_links_embeds_headings_blocks_and_ambiguity() {
    let md = "\
See [[가이드#설치 방법|설치]] and ![[assets/diagram.png]] and [[노트#^blk-1]].\n\
Ignore `[[inline_code]]` and:\n\
```\n\
[[fenced_code]]\n\
```\n\
Ambiguous: [[중복]]\n";

    let links = parse_wiki_links(md);
    assert_eq!(links.len(), 4);
    assert_eq!(links[0].target, "가이드");
    assert_eq!(links[0].subpath.as_deref(), Some("설치 방법"));
    assert_eq!(links[0].alias.as_deref(), Some("설치"));
    assert!(!links[0].is_embed);
    assert!(links[1].is_embed);
    assert_eq!(links[1].target, "assets/diagram.png");
    assert_eq!(links[2].subpath.as_deref(), Some("^blk-1"));

    let paths = vec![
        VaultPath::parse("docs/가이드.md").unwrap(),
        VaultPath::parse("assets/diagram.png").unwrap(),
        VaultPath::parse("노트.md").unwrap(),
        VaultPath::parse("a/중복.md").unwrap(),
        VaultPath::parse("b/중복.md").unwrap(),
    ];
    let src = VaultPath::parse("index.md").unwrap();

    assert_eq!(
        resolve_wiki_target(&src, "가이드", &paths),
        LinkResolution::Resolved(paths[0].clone())
    );
    assert_eq!(
        resolve_wiki_target(&src, "assets/diagram.png", &paths),
        LinkResolution::Resolved(paths[1].clone())
    );
    match resolve_wiki_target(&src, "중복", &paths) {
        LinkResolution::Ambiguous(c) => assert_eq!(c.len(), 2),
        other => panic!("expected Ambiguous, got {other:?}"),
    }

    let target_body = "# 개요\n## 설치 방법\n중요한 문단 ^blk-1\n";
    assert_eq!(
        resolve_subpath_excerpt(target_body, "설치 방법"),
        Some("## 설치 방법")
    );
    assert_eq!(
        resolve_subpath_excerpt(target_body, "^blk-1"),
        Some("중요한 문단 ^blk-1")
    );

    let new_guide = VaultPath::parse("guides/새가이드.md").unwrap();
    let report = rewrite_links_for_rename(&src, md, &paths[0], &new_guide, &paths);
    assert_eq!(report.rewritten_count, 1);
    assert!(
        report
            .markdown
            .contains("[[guides/새가이드#설치 방법|설치]]")
    );
    assert!(report.markdown.contains("`[[inline_code]]`"));
    assert!(report.markdown.contains("[[fenced_code]]"));
    assert_eq!(report.ambiguous_warnings.len(), 1);
    assert!(report.ambiguous_warnings[0].contains("중복"));
}
