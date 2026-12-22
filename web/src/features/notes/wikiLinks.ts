export interface WikiNoteLike {
  id: string;
  title: string;
  vault_path?: string | null;
  trashed?: boolean;
}

export interface WikiLookup<T extends WikiNoteLike = WikiNoteLike> {
  byId: Map<string, T>;
  byFullPath: Map<string, T>;
  byPathNoExt: Map<string, T>;
  byTitle: Map<string, T>;
  byBasename: Map<string, T>;
  allActive: T[];
}

const NON_MARKDOWN_EXT_RE =
  /\.(base|canvas|png|jpe?g|gif|webp|svg|bmp|ico|pdf|mp3|wav|m4a|ogg|mp4|webm|mov|zip|tar|gz|xlsx?|docx?|pptx?|csv|excalidraw)$/i;

export function stripWikiSubtarget(raw: string): string {
  const hashIdx = raw.indexOf('#');
  return (hashIdx >= 0 ? raw.slice(0, hashIdx) : raw).trim();
}

export function normalizeWikiKey(raw: string): string {
  return stripWikiSubtarget(raw)
    .normalize('NFC')
    .replace(/\\/g, '/')
    .replace(/^\.?\//, '')
    .replace(/\/+/g, '/')
    .trim()
    .toLowerCase();
}

export function stripMdExt(key: string): string {
  return key.endsWith('.md') ? key.slice(0, -3) : key;
}

export function isNonMarkdownAssetTarget(rawTarget: string): boolean {
  const clean = stripWikiSubtarget(rawTarget);
  return NON_MARKDOWN_EXT_RE.test(clean);
}

export function buildWikiLookup<T extends WikiNoteLike>(notes: T[]): WikiLookup<T> {
  const byId = new Map<string, T>();
  const byFullPath = new Map<string, T>();
  const byPathNoExt = new Map<string, T>();
  const byTitle = new Map<string, T>();
  const byBasename = new Map<string, T>();
  const allActive: T[] = [];

  for (const n of notes) {
    byId.set(n.id, n);
    if (n.trashed) continue;
    allActive.push(n);

    const titleKey = normalizeWikiKey(n.title);
    if (titleKey) {
      if (!byTitle.has(titleKey)) byTitle.set(titleKey, n);
      const titleNoExt = stripMdExt(titleKey);
      if (titleNoExt && !byTitle.has(titleNoExt)) byTitle.set(titleNoExt, n);
    }

    if (n.vault_path) {
      const fullKey = normalizeWikiKey(n.vault_path);
      if (fullKey) {
        if (!byFullPath.has(fullKey)) byFullPath.set(fullKey, n);
        const noExt = stripMdExt(fullKey);
        if (noExt) {
          if (!byPathNoExt.has(noExt)) byPathNoExt.set(noExt, n);
          const doubleNoExt = stripMdExt(noExt);
          if (doubleNoExt && !byPathNoExt.has(doubleNoExt)) {
            byPathNoExt.set(doubleNoExt, n);
          }
          const lastSlash = noExt.lastIndexOf('/');
          const base = lastSlash >= 0 ? noExt.slice(lastSlash + 1) : noExt;
          if (base && !byBasename.has(base)) byBasename.set(base, n);
          const baseNoExt = stripMdExt(base);
          if (baseNoExt && !byBasename.has(baseNoExt)) byBasename.set(baseNoExt, n);
        }
      }
    }
  }

  return { byId, byFullPath, byPathNoExt, byTitle, byBasename, allActive };
}

export function resolveWikiTarget<T extends WikiNoteLike>(
  lookup: WikiLookup<T>,
  rawTarget: string,
): T | undefined {
  const trimmed = rawTarget.trim();
  if (!trimmed) return undefined;

  const byId = lookup.byId.get(trimmed);
  if (byId) return byId;

  const key = normalizeWikiKey(trimmed);
  if (!key) return undefined;
  const noExt = stripMdExt(key);

  // 1. Exact vault path match (with or without .md)
  const exact =
    lookup.byFullPath.get(key) ??
    lookup.byPathNoExt.get(noExt) ??
    lookup.byFullPath.get(`${noExt}.md`);
  if (exact) return exact;

  // 2. Exact title match (with or without .md)
  const byTitle = lookup.byTitle.get(key) ?? lookup.byTitle.get(noExt);
  if (byTitle) return byTitle;

  // 3. Path suffix match (e.g. "전화 AI/2026-07-16-전화AI-웨이크" inside "01-프로젝트/.../전화 AI/...")
  if (noExt.includes('/')) {
    const suffix = `/${noExt}`;
    const suffixHit = lookup.allActive.find((n) => {
      if (!n.vault_path) return false;
      const pNoExt = stripMdExt(normalizeWikiKey(n.vault_path));
      return pNoExt.endsWith(suffix) || stripMdExt(pNoExt).endsWith(suffix);
    });
    if (suffixHit) return suffixHit;
  }

  // 4. Basename fallback (last path segment)
  const lastSlash = noExt.lastIndexOf('/');
  const base = lastSlash >= 0 ? noExt.slice(lastSlash + 1) : noExt;
  if (base) {
    const baseHit = lookup.byBasename.get(base) ?? lookup.byTitle.get(base);
    if (baseHit) return baseHit;
  }

  return undefined;
}
