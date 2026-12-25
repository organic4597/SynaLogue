import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
  type MouseEvent,
} from 'react';
import {
  Bookmark,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  ExternalLink,
  FilePlus,
  FileText,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  MoreHorizontal,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  RefreshCw,
  RotateCcw,
  Search,
  Tag,
  Trash2,
  X,
} from 'lucide-react';
import { api, type Me } from '../../lib/api';
import { SkeletonList } from '../../app/Skeleton';
import { confirmDialog } from '../../lib/confirmDialog';
import './catalog.css';

type CatalogStatus = 'none' | 'todo' | 'in_progress' | 'done' | 'archived';
type DueFilter = 'all' | 'overdue' | 'today' | 'upcoming' | 'has_due' | 'no_due';
type SortBy =
  | 'updated_desc'
  | 'updated_asc'
  | 'title_asc'
  | 'title_desc'
  | 'due_asc'
  | 'due_desc'
  | 'position_asc';

interface CatalogItem {
  id: string;
  title: string;
  vault_path?: string | null;
  trashed: boolean;
  parent_note_id: string | null;
  parent_title?: string | null;
  position: number;
  status: CatalogStatus;
  due_date: string | null;
  tags: string[];
  created_at?: string;
  updated_at: string;
}

interface SavedView {
  id: string;
  name: string;
  query_text: string;
  status_filter: CatalogStatus | null;
  tag_filter: string | null;
  due_filter: DueFilter;
  parent_note_id: string | null;
  include_trashed: boolean;
  sort_by: SortBy;
}

interface FilterState {
  q: string;
  status: '' | CatalogStatus;
  tag: string;
  due: DueFilter;
  folderScope: string;
  includeTrashed: boolean;
  sort: SortBy;
}

interface FolderNode {
  name: string;
  path: string;
  folders: FolderNode[];
  files: CatalogItem[];
  totalCount: number;
}

type DragPayload =
  | { kind: 'file'; id: string; title: string; currentFolder: string }
  | { kind: 'folder'; path: string; name: string };

type ContextMenuState =
  | { kind: 'file'; x: number; y: number; item: CatalogItem }
  | { kind: 'folder'; x: number; y: number; folderPath: string; folderName: string };

type ModalState =
  | { kind: 'rename-file'; item: CatalogItem; value: string }
  | { kind: 'move-file'; item: CatalogItem; value: string }
  | { kind: 'new-file'; folder: string; value: string }
  | { kind: 'new-folder'; parentFolder: string; value: string }
  | { kind: 'rename-folder'; fromFolder: string; value: string };

const DEFAULT_FILTERS: FilterState = {
  q: '',
  status: '',
  tag: '',
  due: 'all',
  folderScope: '',
  includeTrashed: false,
  sort: 'updated_desc',
};

const STATUS_LABELS: Record<CatalogStatus, string> = {
  none: '없음',
  todo: '할 일',
  in_progress: '진행 중',
  done: '완료',
  archived: '보관',
};

const DUE_LABELS: Record<DueFilter, string> = {
  all: '모든 마감일',
  overdue: '마감 지남',
  today: '오늘 마감',
  upcoming: '7일 이내',
  has_due: '마감일 있음',
  no_due: '마감일 없음',
};

const COLLATOR = new Intl.Collator('ko', { numeric: true, sensitivity: 'base' });
const EXPANDED_KEY = 'syna:catalog:expanded:v1';

function loadExpanded(): Set<string> {
  try {
    const raw = localStorage.getItem(EXPANDED_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return new Set(parsed.filter((v): v is string => typeof v === 'string'));
  } catch {}
  return new Set();
}

function saveExpanded(set: Set<string>) {
  try {
    localStorage.setItem(EXPANDED_KEY, JSON.stringify(Array.from(set)));
  } catch {}
}

function noteFolderOf(item: CatalogItem): string {
  const vp = (item.vault_path ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!vp) return '';
  const idx = vp.lastIndexOf('/');
  return idx >= 0 ? vp.slice(0, idx) : '';
}

function noteFileNameOf(item: CatalogItem): string {
  const vp = (item.vault_path ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (vp) {
    const seg = vp.split('/').pop() ?? '';
    if (seg) return seg;
  }
  const safeTitle = (item.title || '제목 없음').replace(/[\\/]/g, '_').trim() || '제목 없음';
  return safeTitle.toLowerCase().endsWith('.md') ? safeTitle : `${safeTitle}.md`;
}

function formatShortDate(iso: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${mm}-${dd}`;
}

function isValidIsoDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function buildFolderTree(items: CatalogItem[], extraFolders: string[]): { root: FolderNode; allFolderPaths: string[] } {
  interface MutableFolder {
    name: string;
    path: string;
    children: Map<string, MutableFolder>;
    files: CatalogItem[];
  }
  const rootMut: MutableFolder = { name: '', path: '', children: new Map(), files: [] };

  const ensureFolder = (folderPath: string): MutableFolder => {
    const clean = folderPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!clean) return rootMut;
    const parts = clean.split('/').filter(Boolean);
    let cur = rootMut;
    let acc = '';
    for (const seg of parts) {
      acc = acc ? `${acc}/${seg}` : seg;
      let next = cur.children.get(seg);
      if (!next) {
        next = { name: seg, path: acc, children: new Map(), files: [] };
        cur.children.set(seg, next);
      }
      cur = next;
    }
    return cur;
  };

  for (const ef of extraFolders) {
    ensureFolder(ef);
  }
  for (const it of items) {
    const folder = ensureFolder(noteFolderOf(it));
    folder.files.push(it);
  }

  const allFolderPaths: string[] = [];
  const finalize = (m: MutableFolder): FolderNode => {
    const folders = Array.from(m.children.values())
      .map(finalize)
      .sort((a, b) => COLLATOR.compare(a.name, b.name));
    const files = [...m.files].sort((a, b) => COLLATOR.compare(a.title, b.title));
    if (m.path) allFolderPaths.push(m.path);
    const totalCount = files.length + folders.reduce((sum, f) => sum + f.totalCount, 0);
    return { name: m.name, path: m.path, folders, files, totalCount };
  };

  const root = finalize(rootMut);
  allFolderPaths.sort((a, b) => COLLATOR.compare(a, b));
  return { root, allFolderPaths };
}

export default function Catalog({ me }: { me: Me }) {
  void me;
  const [filters, setFilters] = useState<FilterState>(DEFAULT_FILTERS);
  const [items, setItems] = useState<CatalogItem[]>([]);
  const [availableTags, setAvailableTags] = useState<string[]>([]);
  const [views, setViews] = useState<SavedView[]>([]);
  const [deletedView, setDeletedView] = useState<SavedView | null>(null);
  const [activeViewId, setActiveViewId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => loadExpanded());
  const [extraFolders, setExtraFolders] = useState<string[]>([]);
  const [inspectorOpen, setInspectorOpen] = useState(true);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [trashUndo, setTrashUndo] = useState<{ item: CatalogItem; message: string } | null>(null);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), trashUndo?.message === notice ? 8000 : 5000);
    return () => window.clearTimeout(timer);
  }, [notice, trashUndo]);
  const [clearedAttributes, setClearedAttributes] = useState<{
    status: CatalogStatus;
    tags: string[];
    dueDate: string;
  } | null>(null);

  // Drag & drop state
  const [dragging, setDragging] = useState<DragPayload | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null); // '' = root, folderPath = folder

  // Context menu & modal
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);
  const [modal, setModal] = useState<ModalState | null>(null);
  const modalInputRef = useRef<HTMLInputElement | null>(null);
  const ctxMenuRef = useRef<HTMLDivElement | null>(null);
  const ctxMenuReturnFocusRef = useRef<HTMLElement | null>(null);
  const modalReturnFocusRef = useRef<HTMLElement | null>(null);

  // Inspector edit fields
  const [editTitle, setEditTitle] = useState('');
  const [editFolder, setEditFolder] = useState('');
  const [editStatus, setEditStatus] = useState<CatalogStatus>('none');
  const [editDueDate, setEditDueDate] = useState('');
  const [editTags, setEditTags] = useState<string[]>([]);
  const [tagDraft, setTagDraft] = useState('');
  const [newViewName, setNewViewName] = useState('');

  const loadAll = useCallback(async (f: FilterState) => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (f.q.trim()) params.set('q', f.q.trim());
      if (f.status) params.set('status', f.status);
      if (f.tag) params.set('tag', f.tag);
      if (f.due !== 'all') params.set('due', f.due);
      if (f.includeTrashed) params.set('include_trashed', 'true');
      params.set('sort', f.sort);

      const [itemsRes, viewsRes] = await Promise.all([
        api<{ items: CatalogItem[]; tags: string[]; total: number }>(`/catalog/items?${params.toString()}`),
        api<{ views: SavedView[] }>('/catalog/views'),
      ]);
      setItems(itemsRes.items);
      setAvailableTags(itemsRes.tags);
      setViews(viewsRes.views);
    } catch (e) {
      setError(e instanceof Error ? e.message : '문서 목록을 불러오지 못했습니다.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll(filters);
  }, [filters, loadAll]);

  // Close context menu on outside click or Escape
  useEffect(() => {
    if (!ctxMenu) return;
    const onDown = (e: globalThis.MouseEvent) => {
      if ((e.target as HTMLElement | null)?.closest('.cat-ctx-menu')) return;
      setCtxMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setCtxMenu(null);
        requestAnimationFrame(() => ctxMenuReturnFocusRef.current?.focus());
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
      const menuItems = Array.from(
        ctxMenuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [],
      );
      if (menuItems.length === 0) return;
      e.preventDefault();
      const current = menuItems.indexOf(document.activeElement as HTMLButtonElement);
      const next =
        e.key === 'Home'
          ? 0
          : e.key === 'End'
            ? menuItems.length - 1
            : (current + (e.key === 'ArrowDown' ? 1 : -1) + menuItems.length) % menuItems.length;
      menuItems[next]?.focus();
    };
    const frame = requestAnimationFrame(() => {
      ctxMenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    });
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [ctxMenu]);

  useEffect(() => {
    if (modal) {
      if (!modalReturnFocusRef.current?.isConnected) {
        modalReturnFocusRef.current = document.activeElement as HTMLElement | null;
      }
      const timer = window.setTimeout(() => modalInputRef.current?.focus(), 20);
      return () => window.clearTimeout(timer);
    }
    modalReturnFocusRef.current?.focus();
    modalReturnFocusRef.current = null;
  }, [modal]);

  const scopedItems = useMemo(() => {
    if (!filters.folderScope) return items;
    if (filters.folderScope === '__root__') {
      return items.filter((it) => noteFolderOf(it) === '');
    }
    const prefix = `${filters.folderScope}/`;
    return items.filter((it) => {
      const f = noteFolderOf(it);
      return f === filters.folderScope || f.startsWith(prefix);
    });
  }, [items, filters.folderScope]);

  const { root: treeRoot, allFolderPaths } = useMemo(
    () => buildFolderTree(scopedItems, filters.q.trim() || filters.folderScope ? [] : extraFolders),
    [scopedItems, extraFolders, filters.q, filters.folderScope],
  );

  const selectedItem = useMemo(
    () => (selectedId ? items.find((i) => i.id === selectedId) ?? null : null),
    [selectedId, items],
  );

  useEffect(() => {
    if (!selectedItem) return;
    setEditTitle(selectedItem.title);
    setEditFolder(noteFolderOf(selectedItem));
    setEditStatus(selectedItem.status);
    setEditDueDate(selectedItem.due_date ?? '');
    setEditTags(selectedItem.tags);
    setTagDraft('');
    setClearedAttributes(null);
  }, [selectedItem]);

  const updateFilters = (patch: Partial<FilterState>) => {
    setActiveViewId(null);
    setFilters((prev) => ({ ...prev, ...patch }));
  };

  const activeFilterChips: Array<{ key: string; label: string; clear: () => void }> = [];
  if (filters.status) {
    activeFilterChips.push({
      key: 'status',
      label: `상태: ${STATUS_LABELS[filters.status]}`,
      clear: () => updateFilters({ status: '' }),
    });
  }
  if (filters.tag) {
    activeFilterChips.push({
      key: 'tag',
      label: `태그: #${filters.tag}`,
      clear: () => updateFilters({ tag: '' }),
    });
  }
  if (filters.due !== 'all') {
    activeFilterChips.push({
      key: 'due',
      label: `마감일: ${DUE_LABELS[filters.due]}`,
      clear: () => updateFilters({ due: 'all' }),
    });
  }
  if (filters.folderScope) {
    activeFilterChips.push({
      key: 'folder',
      label: `폴더: ${filters.folderScope === '__root__' ? '최상위' : filters.folderScope}`,
      clear: () => updateFilters({ folderScope: '' }),
    });
  }
  if (filters.includeTrashed) {
    activeFilterChips.push({
      key: 'trashed',
      label: '휴지통 포함',
      clear: () => updateFilters({ includeTrashed: false }),
    });
  }
  const clearFilters = () =>
    updateFilters({
      q: '',
      status: '',
      tag: '',
      due: 'all',
      folderScope: '',
      includeTrashed: false,
    });

  const toggleFolder = (folderPath: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(folderPath)) next.delete(folderPath);
      else next.add(folderPath);
      saveExpanded(next);
      return next;
    });
  };

  const expandFolderSubtree = (folderPath: string, open: boolean) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      const targets = [folderPath, ...allFolderPaths.filter((p) => p.startsWith(`${folderPath}/`))];
      for (const p of targets) {
        if (open) next.add(p);
        else next.delete(p);
      }
      saveExpanded(next);
      return next;
    });
  };

  const expandAll = () => {
    const next = new Set(allFolderPaths);
    setExpanded(next);
    saveExpanded(next);
  };

  const collapseAll = () => {
    const next = new Set<string>();
    setExpanded(next);
    saveExpanded(next);
  };

  const openNoteInEditor = (noteId: string) => {
    location.hash = `#문서/${noteId}`;
  };

  const moveNoteToFolder = async (item: CatalogItem, targetFolder: string, newTitle?: string) => {
    const cleanFolder = targetFolder.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const titleToUse = newTitle !== undefined ? newTitle.trim() : item.title;
    const baseName =
      newTitle !== undefined
        ? `${titleToUse.replace(/[\\/]/g, '_')}.md`
        : noteFileNameOf(item);
    const nextVaultPath = cleanFolder ? `${cleanFolder}/${baseName}` : baseName;

    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await api<CatalogItem>(`/catalog/notes/${item.id}/move`, 'POST', {
        vault_path: nextVaultPath,
        ...(newTitle !== undefined ? { title: titleToUse } : {}),
      });
      if (cleanFolder) {
        setExpanded((prev) => {
          const next = new Set(prev);
          const parts = cleanFolder.split('/');
          let acc = '';
          for (const seg of parts) {
            acc = acc ? `${acc}/${seg}` : seg;
            next.add(acc);
          }
          saveExpanded(next);
          return next;
        });
      }
      setNotice(
        newTitle !== undefined
          ? `"${titleToUse}"(으)로 변경했습니다.`
          : `"${item.title}"을(를) ${cleanFolder ? `"${cleanFolder}"` : '루트'}로 이동했습니다.`,
      );
      await loadAll(filters);
    } catch (err) {
      setError(err instanceof Error ? err.message : '문서를 이동하지 못했습니다.');
    } finally {
      setSaving(false);
    }
  };

  const renameOrMoveFolder = async (fromFolder: string, toFolder: string) => {
    const cleanFrom = fromFolder.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const cleanTo = toFolder.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!cleanFrom || cleanFrom === cleanTo) return;
    if (cleanTo && cleanTo.toLowerCase().startsWith(`${cleanFrom.toLowerCase()}/`)) {
      setError('폴더를 자기 자신의 하위 폴더로 이동할 수 없습니다.');
      return;
    }

    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api<{ moved_count: number }>('/catalog/folders/rename', 'POST', {
        from_folder: cleanFrom,
        to_folder: cleanTo,
      });
      setExtraFolders((prev) =>
        prev
          .map((f) => {
            if (f === cleanFrom) return cleanTo;
            if (f.startsWith(`${cleanFrom}/`)) {
              const tail = f.slice(cleanFrom.length + 1);
              return cleanTo ? `${cleanTo}/${tail}` : tail;
            }
            return f;
          })
          .filter(Boolean),
      );
      if (cleanTo) {
        setExpanded((prev) => {
          const next = new Set(prev);
          next.add(cleanTo);
          saveExpanded(next);
          return next;
        });
      }
      setNotice(
        cleanTo
          ? `폴더 "${cleanFrom}" → "${cleanTo}" (${res.moved_count}개 문서 이동)`
          : `폴더 "${cleanFrom}"의 문서 ${res.moved_count}개를 루트로 이동했습니다.`,
      );
      await loadAll(filters);
    } catch (err) {
      setError(err instanceof Error ? err.message : '폴더를 이동/변경하지 못했습니다.');
    } finally {
      setSaving(false);
    }
  };

  const createNoteInFolder = async (folder: string, rawTitle: string) => {
    const title = rawTitle.trim();
    if (!title) return;
    const cleanFolder = folder.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const created = await api<{ id: string }>('/notes', 'POST', {
        title,
        body: `# ${title}\n\n`,
        approval_required: false,
      });
      if (cleanFolder) {
        const safeName = title.replace(/[\\/]/g, '_');
        await api(`/catalog/notes/${created.id}/move`, 'POST', {
          vault_path: `${cleanFolder}/${safeName}.md`,
        });
        setExpanded((prev) => {
          const next = new Set(prev);
          let acc = '';
          for (const seg of cleanFolder.split('/')) {
            acc = acc ? `${acc}/${seg}` : seg;
            next.add(acc);
          }
          saveExpanded(next);
          return next;
        });
      }
      setSelectedId(created.id);
      setNotice(`노트 "${title}"을(를) 생성했습니다.`);
      await loadAll(filters);
    } catch (err) {
      setError(err instanceof Error ? err.message : '노트를 생성하지 못했습니다.');
    } finally {
      setSaving(false);
    }
  };

  const quickUpdateStatus = async (item: CatalogItem, status: CatalogStatus) => {
    setSaving(true);
    setError(null);
    try {
      await api(`/catalog/notes/${item.id}`, 'PUT', { status });
      setNotice(`"${item.title}" 상태를 "${STATUS_LABELS[status]}"(으)로 변경했습니다.`);
      await loadAll(filters);
    } catch (err) {
      setError(err instanceof Error ? err.message : '상태를 변경하지 못했습니다.');
    } finally {
      setSaving(false);
    }
  };

  const toggleTrashNote = async (item: CatalogItem) => {
    setSaving(true);
    setError(null);
    try {
      await api(`/notes/${item.id}/trash`, 'POST', { trashed: !item.trashed });
      const message = item.trashed
        ? `"${item.title}"을(를) 복원했습니다.`
        : `"${item.title}"을(를) 휴지통으로 이동했습니다.`;
      setTrashUndo(item.trashed ? null : { item: { ...item, trashed: true }, message });
      setNotice(message);
      await loadAll(filters);
    } catch (err) {
      setError(err instanceof Error ? err.message : '휴지통 상태를 변경하지 못했습니다.');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveInspector = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedItem) return;
    const dueDate = editDueDate.trim();
    if (dueDate && !isValidIsoDate(dueDate)) {
      setError('마감일은 YYYY-MM-DD 형식의 실제 날짜로 입력하세요. 기존 값은 유지됩니다.');
      setNotice(null);
      return;
    }
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const pendingTags = tagDraft
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const mergedTags = [...editTags];
      const lowerSet = new Set(mergedTags.map((t) => t.toLowerCase()));
      for (const t of pendingTags) {
        if (!lowerSet.has(t.toLowerCase()) && mergedTags.length < 20) {
          lowerSet.add(t.toLowerCase());
          mergedTags.push(t);
        }
      }

      const trimmedTitle = editTitle.trim();
      const curFolder = noteFolderOf(selectedItem);
      const nextFolder = editFolder.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      const titleChanged = Boolean(trimmedTitle && trimmedTitle !== selectedItem.title);
      const folderChanged = nextFolder !== curFolder;

      if (titleChanged || folderChanged) {
        const baseName = titleChanged
          ? `${trimmedTitle.replace(/[\\/]/g, '_')}.md`
          : noteFileNameOf(selectedItem);
        const nextPath = nextFolder ? `${nextFolder}/${baseName}` : baseName;
        await api(`/catalog/notes/${selectedItem.id}/move`, 'POST', {
          vault_path: nextPath,
          ...(titleChanged ? { title: trimmedTitle } : {}),
        });
      }

      await api(`/catalog/notes/${selectedItem.id}`, 'PUT', {
        status: editStatus,
        due_date: dueDate || null,
        tags: mergedTags,
      });

      setTagDraft('');
      setNotice('문서 속성을 저장했습니다.');
      await loadAll(filters);
    } catch (err) {
      setError(err instanceof Error ? err.message : '속성을 저장하지 못했습니다.');
    } finally {
      setSaving(false);
    }
  };

  const handleRevertCatalogEdits = () => {
    if (!selectedItem) return;
    setEditTitle(selectedItem.title);
    setEditFolder(noteFolderOf(selectedItem));
    setEditStatus(selectedItem.status);
    setEditDueDate(selectedItem.due_date ?? '');
    setEditTags(selectedItem.tags);
    setTagDraft('');
    setError(null);
    setNotice('저장된 속성으로 되돌렸습니다.');
  };

  const handleClearAttributes = async () => {
    if (!selectedItem) return;
    if (
      !(await confirmDialog({
        title: '속성 비우기',
        message: `"${selectedItem.title}"의 상태·태그·마감일을 모두 비웁니다. 계속할까요?`,
        confirmLabel: '비우기',
        danger: true,
      }))
    ) {
      return;
    }
    const previous = {
      status: selectedItem.status,
      tags: selectedItem.tags,
      dueDate: selectedItem.due_date ?? '',
    };
    setSaving(true);
    setError(null);
    try {
      await api(`/catalog/notes/${selectedItem.id}`, 'DELETE');
      setClearedAttributes(previous);
      setNotice('상태·태그·마감일을 비웠습니다. 실행 취소할 수 있습니다.');
      await loadAll(filters);
    } catch (err) {
      setError(err instanceof Error ? err.message : '속성을 비우지 못했습니다.');
    } finally {
      setSaving(false);
    }
  };

  const handleUndoClearAttributes = async () => {
    if (!selectedItem || !clearedAttributes) return;
    setSaving(true);
    setError(null);
    try {
      await api(`/catalog/notes/${selectedItem.id}`, 'PUT', {
        status: clearedAttributes.status,
        tags: clearedAttributes.tags,
        due_date: clearedAttributes.dueDate || null,
      });
      setClearedAttributes(null);
      setNotice('속성 비우기를 실행 취소했습니다.');
      await loadAll(filters);
    } catch (err) {
      setError(err instanceof Error ? err.message : '실행 취소에 실패했습니다.');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveView = async (e: FormEvent) => {
    e.preventDefault();
    const name = newViewName.trim();
    if (!name) return;
    setSaving(true);
    setError(null);
    try {
      const created = await api<SavedView>('/catalog/views', 'POST', {
        name,
        query_text: filters.q,
        status_filter: filters.status || null,
        tag_filter: filters.tag || null,
        due_filter: filters.due,
        parent_note_id: null,
        include_trashed: filters.includeTrashed,
        sort_by: filters.sort,
      });
      setViews((prev) => [created, ...prev]);
      setActiveViewId(created.id);
      setNewViewName('');
      setNotice(`보기 "${created.name}"을(를) 저장했습니다.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '보기를 저장하지 못했습니다.');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteView = async (view: SavedView) => {
    const ok = await confirmDialog({
      title: '저장된 보기 삭제',
      message: `보기 "${view.name}"을(를) 삭제할까요?`,
      confirmLabel: '삭제',
      danger: true,
    });
    if (!ok) return;
    setSaving(true);
    setError(null);
    try {
      await api(`/catalog/views/${view.id}`, 'DELETE');
      setViews((prev) => prev.filter((v) => v.id !== view.id));
      if (activeViewId === view.id) setActiveViewId(null);
      setDeletedView(view);
      setNotice(`보기 "${view.name}"을(를) 삭제했습니다. 실행 취소할 수 있습니다.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '보기를 삭제하지 못했습니다.');
    } finally {
      setSaving(false);
    }
  };

  const handleRestoreDeletedView = async () => {
    if (!deletedView) return;
    setSaving(true);
    setError(null);
    try {
      const restored = await api<SavedView>('/catalog/views', 'POST', {
        name: deletedView.name,
        query_text: deletedView.query_text,
        status_filter: deletedView.status_filter,
        tag_filter: deletedView.tag_filter,
        due_filter: deletedView.due_filter,
        parent_note_id: deletedView.parent_note_id,
        include_trashed: deletedView.include_trashed,
        sort_by: deletedView.sort_by,
      });
      setViews((prev) => [restored, ...prev]);
      setDeletedView(null);
      setNotice(`보기 "${restored.name}"을(를) 복원했습니다.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '보기를 복원하지 못했습니다.');
    } finally {
      setSaving(false);
    }
  };

  const handleModalSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!modal) return;
    const val = modal.value.trim();
    const current = modal;
    setModal(null);

    if (current.kind === 'rename-file') {
      if (!val || val === current.item.title) return;
      await moveNoteToFolder(current.item, noteFolderOf(current.item), val);
    } else if (current.kind === 'move-file') {
      await moveNoteToFolder(current.item, val);
    } else if (current.kind === 'new-file') {
      if (!val) return;
      await createNoteInFolder(current.folder, val);
    } else if (current.kind === 'new-folder') {
      if (!val) return;
      const cleanSeg = val.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      if (!cleanSeg) return;
      const fullPath = current.parentFolder ? `${current.parentFolder}/${cleanSeg}` : cleanSeg;
      setExtraFolders((prev) => (prev.includes(fullPath) ? prev : [...prev, fullPath]));
      setExpanded((prev) => {
        const next = new Set(prev);
        let acc = '';
        for (const seg of fullPath.split('/')) {
          acc = acc ? `${acc}/${seg}` : seg;
          next.add(acc);
        }
        saveExpanded(next);
        return next;
      });
      setNotice(`폴더 "${fullPath}"을(를) 추가했습니다. 문서를 드래그해 넣거나 우클릭해 새 노트를 만드세요.`);
    } else if (current.kind === 'rename-folder') {
      await renameOrMoveFolder(current.fromFolder, val);
    }
  };

  // Drag & Drop handlers
  const handleFileDragStart = (e: DragEvent, item: CatalogItem) => {
    const payload: DragPayload = {
      kind: 'file',
      id: item.id,
      title: item.title,
      currentFolder: noteFolderOf(item),
    };
    setDragging(payload);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('application/x-synalogue-drag', JSON.stringify(payload));
  };

  const handleFolderDragStart = (e: DragEvent, folderPath: string, folderName: string) => {
    const payload: DragPayload = { kind: 'folder', path: folderPath, name: folderName };
    setDragging(payload);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('application/x-synalogue-drag', JSON.stringify(payload));
  };

  const handleDragEnd = () => {
    setDragging(null);
    setDropTarget(null);
  };

  const handleDropOnFolder = async (e: DragEvent, targetFolder: string) => {
    e.preventDefault();
    e.stopPropagation();
    setDropTarget(null);
    let payload = dragging;
    if (!payload) {
      try {
        const raw = e.dataTransfer.getData('application/x-synalogue-drag');
        if (raw) payload = JSON.parse(raw) as DragPayload;
      } catch {}
    }
    setDragging(null);
    if (!payload) return;

    if (payload.kind === 'file') {
      if (payload.currentFolder === targetFolder) return;
      const item = items.find((i) => i.id === payload.id);
      if (item) {
        await moveNoteToFolder(item, targetFolder);
      }
    } else if (payload.kind === 'folder') {
      const dest = targetFolder ? `${targetFolder}/${payload.name}` : payload.name;
      if (dest === payload.path) return;
      await renameOrMoveFolder(payload.path, dest);
    }
  };

  const openContextMenu = (
    e: MouseEvent,
    state:
      | { kind: 'file'; item: CatalogItem }
      | { kind: 'folder'; folderPath: string; folderName: string },
  ) => {
    e.preventDefault();
    e.stopPropagation();
    ctxMenuReturnFocusRef.current = e.currentTarget as HTMLElement;
    const x = Math.min(e.clientX, window.innerWidth - 230);
    const y = Math.min(e.clientY, window.innerHeight - 280);
    setCtxMenu({ ...state, x: Math.max(8, x), y: Math.max(8, y) } as ContextMenuState);
  };

  const autoExpandSearch = Boolean(filters.q.trim() || filters.status || filters.tag || filters.due !== 'all');

  const handleDeleteFolder = async (folder: string) => {
    const hasNotes = items.some(
      (item) =>
        !item.trashed &&
        (noteFolderOf(item) === folder || noteFolderOf(item).startsWith(`${folder}/`)),
    );
    if (hasNotes) {
      setError('문서가 남아 있는 폴더는 삭제할 수 없습니다. 문서를 먼저 이동하거나 삭제하세요.');
      return;
    }
    const ok = await confirmDialog({
      title: '빈 폴더 삭제',
      message: `빈 폴더 "${folder}"를 삭제할까요?`,
      confirmLabel: '삭제',
      danger: true,
    });
    if (!ok) return;
    setExtraFolders((prev) =>
      prev.filter((p) => p !== folder && !p.startsWith(`${folder}/`)),
    );
    if (filters.folderScope === folder) {
      updateFilters({ folderScope: '' });
    }
    setNotice(`"${folder}" 폴더를 삭제했습니다.`);
  };

  const renderFolder = (folder: FolderNode, depth: number) => {
    const isOpen = autoExpandSearch || expanded.has(folder.path);
    const isDrop = dropTarget === folder.path;
    const isDragSelf = dragging?.kind === 'folder' && dragging.path === folder.path;
    const indentPx = Math.min(depth, 7) * 18 + 8;

    return (
      <div key={`f:${folder.path}`} role="treeitem" aria-expanded={isOpen}>
        <div
          className={`cat-tree-row is-folder${isDrop ? ' is-drop-target' : ''}${isDragSelf ? ' is-dragging' : ''}`}
          data-cat-folder-path={folder.path}
          style={{ paddingLeft: `${indentPx}px` }}
          draggable
          onDragStart={(e) => handleFolderDragStart(e, folder.path, folder.name)}
          onDragEnd={handleDragEnd}
          onDragOver={(e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            if (dropTarget !== folder.path) setDropTarget(folder.path);
          }}
          onDragLeave={() => {
            if (dropTarget === folder.path) setDropTarget(null);
          }}
          onDrop={(e) => void handleDropOnFolder(e, folder.path)}
          onClick={() => toggleFolder(folder.path)}
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Delete') {
              e.preventDefault();
              handleDeleteFolder(folder.path);
            } else if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              toggleFolder(folder.path);
            }
          }}
          onContextMenu={(e) =>
            openContextMenu(e, {
              kind: 'folder',
              folderPath: folder.path,
              folderName: folder.name,
            })
          }
          title={`${folder.path} (${folder.totalCount}개) · 우클릭 메뉴 · 드래그 이동`}
        >
          {isOpen ? (
            <ChevronDown size={14} className="cat-tree-chevron" aria-hidden="true" />
          ) : (
            <ChevronRight size={14} className="cat-tree-chevron" aria-hidden="true" />
          )}
          {isOpen ? (
            <FolderOpen size={15} className="cat-tree-icon cat-tree-folder-icon" aria-hidden="true" />
          ) : (
            <Folder size={15} className="cat-tree-icon cat-tree-folder-icon" aria-hidden="true" />
          )}
          <span className="cat-tree-name">{folder.name}</span>
          <span className="cat-tree-folder-count">{folder.totalCount}</span>
          <button
            type="button"
            className="cat-row-quick-btn"
            aria-label={`${folder.name} 폴더 메뉴`}
            title="폴더 작업 메뉴"
            onClick={(e) =>
              openContextMenu(e, {
                kind: 'folder',
                folderPath: folder.path,
                folderName: folder.name,
              })
            }
          >
            <MoreHorizontal size={14} aria-hidden="true" />
          </button>
        </div>

        {isOpen && (
          <div role="group">
            {folder.folders.map((sub) => renderFolder(sub, depth + 1))}
            {folder.files.map((item) => renderFile(item, depth + 1))}
          </div>
        )}
      </div>
    );
  };

  const renderFile = (item: CatalogItem, depth: number) => {
    const isSelected = selectedId === item.id;
    const isDragSelf = dragging?.kind === 'file' && dragging.id === item.id;
    const indentPx = Math.min(depth, 7) * 18 + 26;

    return (
      <div
        key={`n:${item.id}`}
        role="treeitem"
        aria-selected={isSelected}
        data-cat-note-id={item.id}
        className={`cat-tree-row is-file${isSelected ? ' is-selected' : ''}${isDragSelf ? ' is-dragging' : ''}`}
        style={{ paddingLeft: `${indentPx}px` }}
        draggable
        onDragStart={(e) => handleFileDragStart(e, item)}
        onDragEnd={handleDragEnd}
        onClick={() => setSelectedId(item.id)}
        onDoubleClick={() => openNoteInEditor(item.id)}
        onContextMenu={(e) => openContextMenu(e, { kind: 'file', item })}
        title={`${item.vault_path ?? item.title} · 더블클릭 문서 열기 · 우클릭 수정 · 드래그 폴더 이동`}
      >
        <FileText size={14} className="cat-tree-icon cat-tree-file-icon" aria-hidden="true" />
        <span className="cat-tree-name">
          {item.title}
          {item.trashed ? ' (휴지통)' : ''}
        </span>

        <span className="cat-tree-meta">
          {item.status !== 'none' && (
            <span className={`cat-status-pill is-${item.status}`}>
              {STATUS_LABELS[item.status]}
            </span>
          )}
          {item.tags.map((t) => (
            <span key={t} className="cat-tag-chip">
              #{t}
            </span>
          ))}
          <span className="cat-tree-date">{formatShortDate(item.updated_at)}</span>
          <button
            type="button"
            className="cat-row-quick-btn"
            aria-label={`${item.title} 작업 메뉴`}
            title="문서 작업 메뉴"
            onClick={(e) => openContextMenu(e, { kind: 'file', item })}
          >
            <MoreHorizontal size={14} aria-hidden="true" />
          </button>
        </span>
      </div>
    );
  };

  return (
    <div className="cat-workspace">
      <header className="cat-header">
        <div className="cat-header-left">
          <h1>정리</h1>
          <span className="cat-header-stats">
            폴더 {allFolderPaths.length}개 · 문서 {scopedItems.length}개
          </span>
        </div>

        <div className="cat-header-actions">
          <button
            type="button"
            className="cat-toolbar-btn"
            onClick={() =>
              setModal({
                kind: 'new-file',
                folder: filters.folderScope && filters.folderScope !== '__root__' ? filters.folderScope : '',
                value: '',
              })
            }
          >
            <FilePlus size={14} aria-hidden="true" />
            새 노트
          </button>
          <button
            type="button"
            className="cat-toolbar-btn"
            onClick={() =>
              setModal({
                kind: 'new-folder',
                parentFolder:
                  filters.folderScope && filters.folderScope !== '__root__' ? filters.folderScope : '',
                value: '',
              })
            }
          >
            <FolderPlus size={14} aria-hidden="true" />
            새 폴더
          </button>
          <button type="button" className="cat-toolbar-btn" onClick={expandAll} title="모든 폴더 펼치기">
            <ChevronsUpDown size={14} aria-hidden="true" />
            모두 펼치기
          </button>
          <button type="button" className="cat-toolbar-btn" onClick={collapseAll} title="모든 폴더 접기">
            <ChevronsDownUp size={14} aria-hidden="true" />
            모두 접기
          </button>
          <button
            type="button"
            className="cat-toolbar-btn"
            onClick={() => void loadAll(filters)}
            disabled={loading}
            title="새로고침"
          >
            <RefreshCw size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="cat-toolbar-btn"
            onClick={() => setInspectorOpen((v) => !v)}
            aria-pressed={inspectorOpen}
            title={inspectorOpen ? '속성 패널 숨기기' : '속성 패널 열기'}
          >
            {inspectorOpen ? (
              <PanelRightClose size={14} aria-hidden="true" />
            ) : (
              <PanelRightOpen size={14} aria-hidden="true" />
            )}
            속성
          </button>
        </div>
      </header>

      <div className="cat-toolbar">
        <div className="cat-search-box">
          <Search size={14} className="cat-search-icon" aria-hidden="true" />
          <input
            type="search"
            id="catalog-search-input"
            name="q"
            value={filters.q}
            onChange={(e) => updateFilters({ q: e.target.value })}
            placeholder="제목, 폴더 경로, 태그로 빠르게 찾기..."
            aria-label="문서 및 폴더 검색"
          />
        </div>

        <select
          id="catalog-status-filter"
          name="status"
          aria-label="상태 필터"
          value={filters.status}
          onChange={(e) => updateFilters({ status: e.target.value as '' | CatalogStatus })}
        >
          <option value="">모든 상태</option>
          {(Object.keys(STATUS_LABELS) as CatalogStatus[]).map((st) => (
            <option key={st} value={st}>
              {STATUS_LABELS[st]}
            </option>
          ))}
        </select>

        <select
          id="catalog-tag-filter"
          name="tag"
          aria-label="태그 필터"
          value={filters.tag}
          onChange={(e) => updateFilters({ tag: e.target.value })}
        >
          <option value="">모든 태그</option>
          {availableTags.map((t) => (
            <option key={t} value={t}>
              #{t}
            </option>
          ))}
        </select>

        <select
          id="catalog-due-filter"
          name="due"
          aria-label="마감일 필터"
          value={filters.due}
          onChange={(e) => updateFilters({ due: e.target.value as DueFilter })}
        >
          {(Object.keys(DUE_LABELS) as DueFilter[]).map((k) => (
            <option key={k} value={k}>
              {DUE_LABELS[k]}
            </option>
          ))}
        </select>

        <label className="row" style={{ gap: 5, fontSize: '0.82rem', cursor: 'pointer', whiteSpace: 'nowrap' }}>
          <input
            type="checkbox"
            name="include_trashed"
            checked={filters.includeTrashed}
            onChange={(e) => updateFilters({ includeTrashed: e.target.checked })}
          />
          휴지통 포함
        </label>
      </div>

      {activeFilterChips.length > 0 && (
        <div className="cat-active-filters" role="group" aria-label="활성 필터">
          {activeFilterChips.map((chip) => (
            <button
              key={chip.key}
              type="button"
              className="cat-filter-chip"
              onClick={chip.clear}
              aria-label={`${chip.label} 해제`}
            >
              {chip.label} <span aria-hidden="true">×</span>
            </button>
          ))}
          <button type="button" className="cat-toolbar-btn" onClick={clearFilters}>
            <RotateCcw size={13} aria-hidden="true" /> 필터 초기화
          </button>
        </div>
      )}

      {filters.folderScope && (
        <div className="cat-scope-bar">
          <span>
            폴더 범위:{' '}
            <strong>
              {filters.folderScope === '__root__' ? '최상위(루트) 문서만' : filters.folderScope}
            </strong>
          </span>
          <button
            type="button"
            className="cat-toolbar-btn"
            onClick={() => updateFilters({ folderScope: '' })}
          >
            <X size={13} aria-hidden="true" /> 범위 해제
          </button>
        </div>
      )}

      {error && (
        <div className="banner danger" role="alert">
          {error}
        </div>
      )}
      {notice && (
        <div className="banner" role="status">
          {notice}
          {trashUndo?.message === notice && (
            <button type="button" disabled={saving} onClick={() => void toggleTrashNote(trashUndo.item)}>
              실행 취소
            </button>
          )}
        </div>
      )}

      <div className={`cat-layout${inspectorOpen ? '' : ' is-inspector-hidden'}`}>
        <section className="cat-tree-panel" aria-label="폴더 및 문서 트리">
          <div className="cat-tree-head">
            <span>드래그로 파일/폴더 이동 · 우클릭으로 수정 · 더블클릭으로 문서 열기</span>
            <span>{loading ? '불러오는 중…' : `${scopedItems.length}건`}</span>
          </div>

          <div
            className={`cat-root-drop${dropTarget === '' ? ' is-drop-target' : ''}`}
            data-cat-folder-path=""
            onDragOver={(e) => {
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
              if (dropTarget !== '') setDropTarget('');
            }}
            onDragLeave={() => {
              if (dropTarget === '') setDropTarget(null);
            }}
            onDrop={(e) => void handleDropOnFolder(e, '')}
          >
            <span>루트 (최상위 보관함) — 여기로 드래그하면 최상위로 이동</span>
            {dragging && (
              <strong>
                이동 중: {dragging.kind === 'file' ? dragging.title : dragging.path}
              </strong>
            )}
          </div>

          <div className="cat-tree-body syna-enter" role="tree" aria-label="노트 폴더 계층">
            {loading && scopedItems.length === 0 ? (
              <div style={{ padding: '8px 12px' }}>
                <SkeletonList rows={6} label="문서 트리를 불러오는 중…" />
              </div>
            ) : treeRoot.folders.length === 0 && treeRoot.files.length === 0 ? (
              <p className="muted" style={{ padding: '16px 12px' }}>
                조건에 맞는 문서나 폴더가 없습니다.
              </p>
            ) : (
              <>
                {treeRoot.folders.map((f) => renderFolder(f, 0))}
                {treeRoot.files.map((n) => renderFile(n, 0))}
              </>
            )}
          </div>
        </section>

        {inspectorOpen && (
          <aside className="cat-inspector" aria-label="문서 속성 및 저장된 보기">
            <div className="cat-inspector-section">
              <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                <strong style={{ fontSize: '0.9rem' }}>선택한 문서</strong>
                {selectedItem && (
                  <button
                    type="button"
                    className="cat-toolbar-btn"
                    onClick={() => openNoteInEditor(selectedItem.id)}
                  >
                    <ExternalLink size={13} aria-hidden="true" /> 열기
                  </button>
                )}
              </div>

              {!selectedItem ? (
                <p className="muted" style={{ fontSize: '0.82rem', margin: 0 }}>
                  왼쪽 트리에서 문서를 선택하면 경로·상태·태그·마감일을 편집할 수 있습니다.
                </p>
              ) : (
                <form onSubmit={(e) => void handleSaveInspector(e)} className="stack" style={{ gap: 10 }}>
                  <div className="cat-path-badge">{selectedItem.vault_path ?? `(루트) ${selectedItem.title}`}</div>

                  <label>
                    제목
                    <input
                      type="text"
                      value={editTitle}
                      onChange={(e) => setEditTitle(e.target.value)}
                      maxLength={200}
                    />
                  </label>

                  <label>
                    폴더 경로 (비우면 루트)
                    <input
                      type="text"
                      value={editFolder}
                      onChange={(e) => setEditFolder(e.target.value)}
                      placeholder="예: 01-프로젝트/기획"
                      list="cat-folder-suggestions"
                    />
                    <datalist id="cat-folder-suggestions">
                      {allFolderPaths.map((p) => (
                        <option key={p} value={p} />
                      ))}
                    </datalist>
                  </label>

                  <label>
                    상태
                    <select
                      value={editStatus}
                      onChange={(e) => setEditStatus(e.target.value as CatalogStatus)}
                    >
                      {(Object.keys(STATUS_LABELS) as CatalogStatus[]).map((st) => (
                        <option key={st} value={st}>
                          {STATUS_LABELS[st]}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label>
                    마감일
                    <input
                      type="text"
                      inputMode="numeric"
                      autoComplete="off"
                      maxLength={10}
                      placeholder="YYYY-MM-DD"
                      title="마감일은 YYYY-MM-DD 형식의 실제 날짜로 입력하세요."
                      aria-label="마감일"
                      value={editDueDate}
                      aria-invalid={Boolean(editDueDate && !isValidIsoDate(editDueDate))}
                      onChange={(e) => setEditDueDate(e.target.value)}
                    />
                    <span className="muted">예: 2026-12-31 · 잘못된 날짜는 저장하지 않습니다.</span>
                  </label>

                  <div className="stack" style={{ gap: 5 }}>
                    <span style={{ fontSize: '0.8rem', color: 'var(--syna-ink-secondary)' }}>태그</span>
                    <div className="row" style={{ flexWrap: 'wrap', gap: 5 }}>
                      {editTags.map((t) => (
                        <span key={t} className="cat-tag-chip row" style={{ gap: 4 }}>
                          <Tag size={11} aria-hidden="true" />
                          {t}
                          <button
                            type="button"
                            aria-label={`${t} 태그 제거`}
                            onClick={() => setEditTags((prev) => prev.filter((x) => x !== t))}
                            style={{
                              minHeight: 0,
                              minWidth: 0,
                              padding: 0,
                              border: 0,
                              background: 'transparent',
                              boxShadow: 'none',
                              cursor: 'pointer',
                            }}
                          >
                            <X size={11} aria-hidden="true" />
                          </button>
                        </span>
                      ))}
                    </div>
                    <input
                      type="text"
                      value={tagDraft}
                      onChange={(e) => setTagDraft(e.target.value)}
                      placeholder="태그 입력 (쉼표 구분)"
                      aria-label="태그 입력"
                    />
                  </div>

                  <div className="row" style={{ justifyContent: 'space-between', gap: 6, marginTop: 4 }}>
                    <div className="row" style={{ gap: 6 }}>
                      <button
                        type="button"
                        onClick={handleRevertCatalogEdits}
                        disabled={saving}
                        style={{ fontSize: '0.8rem', padding: '5px 9px' }}
                      >
                        변경 취소
                      </button>
                      <button
                        type="button"
                        className="danger"
                        onClick={() => void handleClearAttributes()}
                        disabled={saving}
                        style={{ fontSize: '0.8rem', padding: '5px 9px' }}
                      >
                        속성 비우기
                      </button>
                      {clearedAttributes && (
                        <button
                          type="button"
                          onClick={() => void handleUndoClearAttributes()}
                          disabled={saving}
                          style={{ fontSize: '0.8rem', padding: '5px 9px' }}
                        >
                          실행 취소
                        </button>
                      )}
                    </div>
                    <button type="submit" className="primary" disabled={saving}>
                      {saving ? '저장 중...' : '속성 저장'}
                    </button>
                  </div>
                </form>
              )}
            </div>

            <div className="cat-inspector-section">
              <strong className="row" style={{ alignItems: 'center', gap: 6, fontSize: '0.88rem' }}>
                <Bookmark size={14} aria-hidden="true" /> 저장된 보기 ({views.length})
              </strong>
              <form onSubmit={(e) => void handleSaveView(e)} className="row" style={{ gap: 6 }}>
                <input
                  type="text"
                  value={newViewName}
                  onChange={(e) => setNewViewName(e.target.value)}
                  placeholder="현재 필터를 보기로 저장..."
                  aria-label="저장할 보기 이름"
                  style={{ flex: 1, minWidth: 0, height: 32, minHeight: 32 }}
                />
                <button type="submit" className="cat-toolbar-btn" disabled={saving || !newViewName.trim()}>
                  저장
                </button>
              </form>
              {views.length > 0 && (
                <div className="stack" style={{ gap: 4 }}>
                  {views.map((v) => (
                    <div key={v.id} className="row" style={{ justifyContent: 'space-between', gap: 4 }}>
                      <button
                        type="button"
                        className={`cat-tree-row${activeViewId === v.id ? ' is-selected' : ''}`}
                        onClick={() => {
                          setActiveViewId(v.id);
                          setFilters({
                            q: v.query_text,
                            status: v.status_filter ?? '',
                            tag: v.tag_filter ?? '',
                            due: v.due_filter,
                            folderScope: '',
                            includeTrashed: v.include_trashed,
                            sort: v.sort_by,
                          });
                        }}
                      >
                        <span className="cat-tree-name">{v.name}</span>
                      </button>
                      <button
                        type="button"
                        className="cat-row-quick-btn"
                        style={{ opacity: 0.7 }}
                        aria-label={`${v.name} 삭제`}
                        onClick={() => void handleDeleteView(v)}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
              {deletedView && (
                <button
                  type="button"
                  className="cat-toolbar-btn"
                  onClick={() => void handleRestoreDeletedView()}
                  disabled={saving}
                >
                  "{deletedView.name}" 보기 복원
                </button>
              )}
            </div>
          </aside>
        )}
      </div>

      {/* Right-Click Context Menu */}
      {ctxMenu && (
        <div
          ref={ctxMenuRef}
          className="cat-ctx-menu"
          role="menu"
          style={{ left: `${ctxMenu.x}px`, top: `${ctxMenu.y}px` }}
        >
          {ctxMenu.kind === 'file' ? (
            <>
              <div className="cat-ctx-header">{ctxMenu.item.title}</div>
              <button
                type="button"
                role="menuitem"
                className="cat-ctx-item"
                onClick={() => {
                  const id = ctxMenu.item.id;
                  setCtxMenu(null);
                  openNoteInEditor(id);
                }}
              >
                <ExternalLink size={14} aria-hidden="true" /> 문서에서 열기
              </button>
              <button
                type="button"
                role="menuitem"
                className="cat-ctx-item"
                onClick={() => {
                  const item = ctxMenu.item;
                  setCtxMenu(null);
                  modalReturnFocusRef.current = ctxMenuReturnFocusRef.current;
                  setModal({ kind: 'rename-file', item, value: item.title });
                }}
              >
                <Pencil size={14} aria-hidden="true" /> 이름 변경
              </button>
              <button
                type="button"
                role="menuitem"
                className="cat-ctx-item"
                onClick={() => {
                  const item = ctxMenu.item;
                  setCtxMenu(null);
                  modalReturnFocusRef.current = ctxMenuReturnFocusRef.current;
                  setModal({ kind: 'move-file', item, value: noteFolderOf(item) });
                }}
              >
                <FolderInput size={14} aria-hidden="true" /> 폴더 이동
              </button>
              <button
                type="button"
                role="menuitem"
                className="cat-ctx-item"
                onClick={() => {
                  const folder = noteFolderOf(ctxMenu.item);
                  setCtxMenu(null);
                  modalReturnFocusRef.current = ctxMenuReturnFocusRef.current;
                  setModal({ kind: 'new-file', folder, value: '' });
                }}
              >
                <FilePlus size={14} aria-hidden="true" /> 같은 폴더에 새 노트
              </button>
              <div className="cat-ctx-sep" />
              <div className="cat-ctx-status-row">
                {(Object.keys(STATUS_LABELS) as CatalogStatus[]).map((st) => (
                  <button
                    key={st}
                    type="button"
                    className={`cat-ctx-status-chip${ctxMenu.item.status === st ? ' is-active' : ''}`}
                    onClick={() => {
                      const item = ctxMenu.item;
                      setCtxMenu(null);
                      void quickUpdateStatus(item, st);
                    }}
                  >
                    {STATUS_LABELS[st]}
                  </button>
                ))}
              </div>
              <div className="cat-ctx-sep" />
              <button
                type="button"
                role="menuitem"
                className={`cat-ctx-item${ctxMenu.item.trashed ? '' : ' is-danger'}`}
                onClick={() => {
                  const item = ctxMenu.item;
                  setCtxMenu(null);
                  void toggleTrashNote(item);
                }}
              >
                {ctxMenu.item.trashed ? (
                  <>
                    <RotateCcw size={14} aria-hidden="true" /> 휴지통에서 복원
                  </>
                ) : (
                  <>
                    <Trash2 size={14} aria-hidden="true" /> 휴지통으로 이동
                  </>
                )}
              </button>
            </>
          ) : (
            <>
              <div className="cat-ctx-header">{ctxMenu.folderPath}</div>
              <button
                type="button"
                role="menuitem"
                className="cat-ctx-item"
                onClick={() => {
                  const folder = ctxMenu.folderPath;
                  setCtxMenu(null);
                  modalReturnFocusRef.current = ctxMenuReturnFocusRef.current;
                  setModal({ kind: 'new-file', folder, value: '' });
                }}
              >
                <FilePlus size={14} aria-hidden="true" /> 이 폴더에 새 노트 만들기
              </button>
              <button
                type="button"
                role="menuitem"
                className="cat-ctx-item"
                onClick={() => {
                  const parentFolder = ctxMenu.folderPath;
                  setCtxMenu(null);
                  modalReturnFocusRef.current = ctxMenuReturnFocusRef.current;
                  setModal({ kind: 'new-folder', parentFolder, value: '' });
                }}
              >
                <FolderPlus size={14} aria-hidden="true" /> 하위 폴더 만들기
              </button>
              <button
                type="button"
                role="menuitem"
                className="cat-ctx-item"
                onClick={() => {
                  const folder = ctxMenu.folderPath;
                  setCtxMenu(null);
                  handleDeleteFolder(folder);
                }}
              >
                <Trash2 size={14} aria-hidden="true" /> 빈 폴더 삭제
              </button>
              <button
                type="button"
                role="menuitem"
                className="cat-ctx-item"
                onClick={() => {
                  const fromFolder = ctxMenu.folderPath;
                  setCtxMenu(null);
                  modalReturnFocusRef.current = ctxMenuReturnFocusRef.current;
                  setModal({ kind: 'rename-folder', fromFolder, value: fromFolder });
                }}
              >
                <Pencil size={14} aria-hidden="true" /> 폴더 이름 / 경로 변경
              </button>
              <div className="cat-ctx-sep" />
              <button
                type="button"
                role="menuitem"
                className="cat-ctx-item"
                onClick={() => {
                  const folder = ctxMenu.folderPath;
                  setCtxMenu(null);
                  updateFilters({ folderScope: folder });
                }}
              >
                <Search size={14} aria-hidden="true" /> 이 폴더만 보기
              </button>
              <button
                type="button"
                role="menuitem"
                className="cat-ctx-item"
                onClick={() => {
                  const folder = ctxMenu.folderPath;
                  setCtxMenu(null);
                  expandFolderSubtree(folder, true);
                }}
              >
                <ChevronsUpDown size={14} aria-hidden="true" /> 하위 폴더 모두 펼치기
              </button>
              <button
                type="button"
                role="menuitem"
                className="cat-ctx-item"
                onClick={() => {
                  const folder = ctxMenu.folderPath;
                  setCtxMenu(null);
                  expandFolderSubtree(folder, false);
                }}
              >
                <ChevronsDownUp size={14} aria-hidden="true" /> 하위 폴더 모두 접기
              </button>
            </>
          )}
        </div>
      )}

      {/* Rename / Move / Create Modal */}
      {modal && (
        <div
          className="cat-modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setModal(null);
          }}
        >
          <form
            className="cat-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="cat-modal-title"
            onSubmit={(e) => void handleModalSubmit(e)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                setModal(null);
                return;
              }
              if (e.key !== 'Tab') return;
              const focusable = Array.from(
                e.currentTarget.querySelectorAll<HTMLElement>(
                  'input, button, [tabindex]:not([tabindex="-1"])',
                ),
              ).filter((el) => !el.hasAttribute('disabled'));
              if (focusable.length === 0) return;
              const first = focusable[0];
              const last = focusable[focusable.length - 1];
              if (e.shiftKey && document.activeElement === first) {
                e.preventDefault();
                last.focus();
              } else if (!e.shiftKey && document.activeElement === last) {
                e.preventDefault();
                first.focus();
              }
            }}
          >
            <h3 id="cat-modal-title">
              {modal.kind === 'rename-file'
                ? '문서 이름 변경'
                : modal.kind === 'move-file'
                  ? '문서 폴더 이동'
                  : modal.kind === 'new-file'
                    ? `새 노트 만들기${modal.folder ? ` (${modal.folder})` : ''}`
                    : modal.kind === 'new-folder'
                      ? `새 폴더 만들기${modal.parentFolder ? ` (${modal.parentFolder})` : ''}`
                      : '폴더 이름 / 경로 변경'}
            </h3>
            <input
              ref={modalInputRef}
              type="text"
              value={modal.value}
              onChange={(e) => setModal({ ...modal, value: e.target.value })}
              placeholder={
                modal.kind === 'move-file' || modal.kind === 'rename-folder'
                  ? '예: 01-프로젝트/기획 (비우면 루트)'
                  : modal.kind === 'new-folder'
                    ? '새 폴더 이름'
                    : '노트 제목'
              }
              list={modal.kind === 'move-file' ? 'cat-folder-suggestions' : undefined}
            />
            <div className="cat-modal-actions">
              <button type="button" onClick={() => setModal(null)}>
                취소
              </button>
              <button type="submit" className="primary" disabled={saving}>
                확인
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
