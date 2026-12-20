import { ContextTray } from '../../app/InspectorContext';
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  Bookmark,
  Calendar,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileText,
  FolderTree,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Tag,
  Trash2,
  X,
} from 'lucide-react';
import { api, type Me } from '../../lib/api';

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
  parentScope: '' | 'root' | string;
  includeTrashed: boolean;
  sort: SortBy;
}

const DEFAULT_FILTERS: FilterState = {
  q: '',
  status: '',
  tag: '',
  due: 'all',
  parentScope: '',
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

const SORT_LABELS: Record<SortBy, string> = {
  updated_desc: '최근 수정순',
  updated_asc: '오래된 수정순',
  title_asc: '제목 오름차순',
  title_desc: '제목 내림차순',
  due_asc: '마감일 빠른순',
  due_desc: '마감일 늦은순',
  position_asc: '정렬 순서',
};

function todayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getDescendants(items: CatalogItem[], rootId: string): Set<string> {
  const childrenMap = new Map<string, string[]>();
  for (const it of items) {
    if (it.parent_note_id) {
      const list = childrenMap.get(it.parent_note_id) ?? [];
      list.push(it.id);
      childrenMap.set(it.parent_note_id, list);
    }
  }
  const visited = new Set<string>([rootId]);
  const stack = [rootId];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const childId of childrenMap.get(cur) ?? []) {
      if (!visited.has(childId)) {
        visited.add(childId);
        stack.push(childId);
      }
    }
  }
  return visited;
}

export default function Catalog({ me }: { me: Me }) {
  const [filters, setFilters] = useState<FilterState>(DEFAULT_FILTERS);
  const [items, setItems] = useState<CatalogItem[]>([]);
  const [treeItems, setTreeItems] = useState<CatalogItem[]>([]);
  const [availableTags, setAvailableTags] = useState<string[]>([]);
  const [views, setViews] = useState<SavedView[]>([]);
  const [activeViewId, setActiveViewId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [newNoteTitle, setNewNoteTitle] = useState('');
  const [createUnderSelected, setCreateUnderSelected] = useState(false);
  const [newViewName, setNewViewName] = useState('');

  const [editParentId, setEditParentId] = useState('');
  const [editPosition, setEditPosition] = useState('0');
  const [editStatus, setEditStatus] = useState<CatalogStatus>('none');
  const [editDueDate, setEditDueDate] = useState('');
  const [editTags, setEditTags] = useState<string[]>([]);
  const [tagDraft, setTagDraft] = useState('');

  const loadAll = useCallback(async (f: FilterState) => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (f.q.trim()) params.set('q', f.q.trim());
      if (f.status) params.set('status', f.status);
      if (f.tag) params.set('tag', f.tag);
      if (f.due !== 'all') params.set('due', f.due);
      if (f.parentScope === 'root') {
        params.set('parent_id', 'root');
      } else if (f.parentScope) {
        params.set('subtree_id', f.parentScope);
      }
      if (f.includeTrashed) params.set('include_trashed', 'true');
      params.set('sort', f.sort);

      const treeParams = f.includeTrashed ? '?include_trashed=true' : '';
      const [itemsRes, treeRes, viewsRes] = await Promise.all([
        api<{ items: CatalogItem[]; tags: string[]; total: number }>(
          `/catalog/items?${params.toString()}`,
        ),
        api<{ items: CatalogItem[] }>(`/catalog/tree${treeParams}`),
        api<{ views: SavedView[] }>('/catalog/views'),
      ]);
      setItems(itemsRes.items);
      setAvailableTags(itemsRes.tags);
      setTreeItems(treeRes.items);
      setViews(viewsRes.views);
    } catch (e) {
      setError(e instanceof Error ? e.message : '카탈로그를 불러오지 못했습니다.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll(filters);
  }, [filters, loadAll]);

  const treeById = useMemo(() => {
    const map = new Map<string, CatalogItem>();
    for (const it of treeItems) map.set(it.id, it);
    return map;
  }, [treeItems]);

  const childrenByParent = useMemo(() => {
    const map = new Map<string | null, CatalogItem[]>();
    for (const it of treeItems) {
      const pid = it.parent_note_id && treeById.has(it.parent_note_id) ? it.parent_note_id : null;
      const list = map.get(pid) ?? [];
      list.push(it);
      map.set(pid, list);
    }
    return map;
  }, [treeItems, treeById]);

  const selectedItem = useMemo(
    () => (selectedId ? treeById.get(selectedId) ?? items.find((i) => i.id === selectedId) ?? null : null),
    [selectedId, treeById, items],
  );

  useEffect(() => {
    if (!selectedItem) return;
    setEditParentId(selectedItem.parent_note_id ?? '');
    setEditPosition(String(selectedItem.position ?? 0));
    setEditStatus(selectedItem.status);
    setEditDueDate(selectedItem.due_date ?? '');
    setEditTags(selectedItem.tags);
    setTagDraft('');
  }, [selectedItem]);

  const disallowedParents = useMemo(() => {
    if (!selectedItem) return new Set<string>();
    return getDescendants(treeItems, selectedItem.id);
  }, [selectedItem, treeItems]);

  const updateFilters = (patch: Partial<FilterState>) => {
    setActiveViewId(null);
    setFilters((prev) => ({ ...prev, ...patch }));
  };

  const applySavedView = (view: SavedView) => {
    setActiveViewId(view.id);
    setFilters({
      q: view.query_text,
      status: view.status_filter ?? '',
      tag: view.tag_filter ?? '',
      due: view.due_filter,
      parentScope: view.parent_note_id ?? '',
      includeTrashed: view.include_trashed,
      sort: view.sort_by,
    });
    setNotice(`보기 "${view.name}"을(를) 적용했습니다.`);
  };

  const handleSaveView = async (e: FormEvent) => {
    e.preventDefault();
    const name = newViewName.trim();
    if (!name) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const created = await api<SavedView>('/catalog/views', 'POST', {
        name,
        query_text: filters.q,
        status_filter: filters.status || null,
        tag_filter: filters.tag || null,
        due_filter: filters.due,
        parent_note_id:
          filters.parentScope && filters.parentScope !== 'root' ? filters.parentScope : null,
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
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await api(`/catalog/views/${view.id}`, 'DELETE');
      setViews((prev) => prev.filter((v) => v.id !== view.id));
      if (activeViewId === view.id) setActiveViewId(null);
      setNotice(`보기 "${view.name}"을(를) 삭제했습니다.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '보기를 삭제하지 못했습니다.');
    } finally {
      setSaving(false);
    }
  };

  const handleCreateNote = async (e: FormEvent) => {
    e.preventDefault();
    const title = newNoteTitle.trim();
    if (!title) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const created = await api<{ id: string }>('/notes', 'POST', {
        title,
        body: '',
        approval_required: false,
      });
      if (createUnderSelected && selectedItem && !selectedItem.trashed) {
        await api(`/catalog/notes/${created.id}`, 'PUT', {
          parent_note_id: selectedItem.id,
        });
      }
      setNewNoteTitle('');
      setSelectedId(created.id);
      setNotice(`노트 "${title}"을(를) 생성했습니다.`);
      await loadAll(filters);
    } catch (err) {
      setError(err instanceof Error ? err.message : '노트를 생성하지 못했습니다.');
    } finally {
      setSaving(false);
    }
  };

  const addDraftTags = () => {
    const parts = tagDraft
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0) return;
    const lowerSet = new Set(editTags.map((t) => t.toLowerCase()));
    const next = [...editTags];
    for (const p of parts) {
      if (!lowerSet.has(p.toLowerCase()) && next.length < 20) {
        lowerSet.add(p.toLowerCase());
        next.push(p);
      }
    }
    setEditTags(next);
    setTagDraft('');
  };

  const handleSaveProperties = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedItem) return;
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
      const posNum = Number.parseInt(editPosition, 10);
      if (Number.isNaN(posNum) || posNum < 0) {
        setError('정렬 순서는 0 이상의 숫자여야 합니다.');
        setSaving(false);
        return;
      }
      await api<CatalogItem>(`/catalog/notes/${selectedItem.id}`, 'PUT', {
        parent_note_id: editParentId || null,
        position: posNum,
        status: editStatus,
        due_date: editDueDate || null,
        tags: mergedTags,
      });
      setTagDraft('');
      setNotice(`"${selectedItem.title}"의 계층 및 속성을 저장했습니다.`);
      await loadAll(filters);
    } catch (err) {
      setError(err instanceof Error ? err.message : '속성을 저장하지 못했습니다.');
    } finally {
      setSaving(false);
    }
  };

  const handleResetProperties = async () => {
    if (!selectedItem) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await api(`/catalog/notes/${selectedItem.id}`, 'DELETE');
      setNotice(`"${selectedItem.title}"의 카탈로그 속성을 초기화했습니다.`);
      await loadAll(filters);
    } catch (err) {
      setError(err instanceof Error ? err.message : '속성 초기화에 실패했습니다.');
    } finally {
      setSaving(false);
    }
  };

  const renderTree = (parentId: string | null, depth: number, visited: Set<string>) => {
    const nodes = childrenByParent.get(parentId) ?? [];
    return nodes.map((node) => {
      if (visited.has(node.id)) return null;
      const nextVisited = new Set(visited);
      nextVisited.add(node.id);
      const kids = childrenByParent.get(node.id) ?? [];
      const isCollapsed = Boolean(collapsed[node.id]);
      const isSelected = selectedId === node.id;
      return (
        <div key={node.id} role="treeitem" aria-selected={isSelected} aria-expanded={kids.length > 0 ? !isCollapsed : undefined}>
          <div
            className={`row${isSelected ? ' selected' : ''}`}
            style={{
              alignItems: 'center',
              justifyContent: 'space-between',
              paddingLeft: `${depth * 14 + 4}px`,
              paddingTop: 3,
              paddingBottom: 3,
              borderRadius: 6,
            }}
          >
            <div className="row" style={{ alignItems: 'center', gap: 4, flex: 1, minWidth: 0 }}>
              {kids.length > 0 ? (
                <button
                  type="button"
                  aria-label={isCollapsed ? '하위 노트 펼치기' : '하위 노트 접기'}
                  onClick={() => setCollapsed((prev) => ({ ...prev, [node.id]: !prev[node.id] }))}
                  style={{ padding: 2 }}
                >
                  {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                </button>
              ) : (
                <span style={{ width: 18, display: 'inline-block' }} />
              )}
              <button
                type="button"
                onClick={() => setSelectedId(node.id)}
                style={{
                  textAlign: 'left',
                  flex: 1,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                <FileText size={13} style={{ marginRight: 4, verticalAlign: 'middle' }} />
                {node.title}
                {node.trashed ? ' (휴지통)' : ''}
              </button>
            </div>
            <button
              type="button"
              className="muted"
              title="이 노드 하위만 필터링"
              aria-label={`${node.title} 하위 필터링`}
              onClick={() => updateFilters({ parentScope: node.id })}
              style={{ fontSize: 11, padding: '2px 6px' }}
            >
              하위
            </button>
          </div>
          {kids.length > 0 && !isCollapsed && (
            <div role="group">{renderTree(node.id, depth + 1, nextVisited)}</div>
          )}
        </div>
      );
    });
  };

  const today = todayIso();
  const scopedParentTitle =
    filters.parentScope === 'root'
      ? '최상위 노트만'
      : filters.parentScope
        ? treeById.get(filters.parentScope)?.title ?? '선택된 하위 트리'
        : null;

  return (
    <div className="catalog-workspace">
      <ContextTray>
      <aside className="stack scroll" aria-label="카탈로그 탐색">
        <div className="panel stack">
          <div className="row" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
            <strong className="row" style={{ alignItems: 'center', gap: 6 }}>
              <FolderTree size={16} /> 노트 계층
            </strong>
            <span className="muted" style={{ fontSize: 12 }}>
              {treeItems.length}개
            </span>
          </div>

          <div className="row" style={{ gap: 6 }}>
            <button
              type="button"
              className={filters.parentScope === '' ? 'selected' : ''}
              onClick={() => updateFilters({ parentScope: '' })}
            >
              전체
            </button>
            <button
              type="button"
              className={filters.parentScope === 'root' ? 'selected' : ''}
              onClick={() => updateFilters({ parentScope: 'root' })}
            >
              최상위만
            </button>
          </div>

          <div role="tree" aria-label="소유 노트 계층 트리" className="stack" style={{ gap: 2 }}>
            {treeItems.length === 0 ? (
              <p className="muted" style={{ fontSize: 13 }}>
                소유한 노트가 없습니다.
              </p>
            ) : (
              renderTree(null, 0, new Set())
            )}
          </div>

          <form onSubmit={handleCreateNote} className="stack" style={{ gap: 6, marginTop: 8 }}>
            <label htmlFor="catalog-new-note" className="muted" style={{ fontSize: 12 }}>
              빠른 노트 생성
            </label>
            <input
              id="catalog-new-note"
              type="text"
              value={newNoteTitle}
              onChange={(e) => setNewNoteTitle(e.target.value)}
              placeholder="새 노트 제목"
              maxLength={200}
            />
            {selectedItem && !selectedItem.trashed && (
              <label className="row" style={{ alignItems: 'center', gap: 6, fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={createUnderSelected}
                  onChange={(e) => setCreateUnderSelected(e.target.checked)}
                />
                "{selectedItem.title}" 하위에 생성
              </label>
            )}
            <button type="submit" className="primary" disabled={saving || !newNoteTitle.trim()}>
              <Plus size={14} style={{ verticalAlign: 'middle', marginRight: 4 }} />
              노트 만들기
            </button>
          </form>
        </div>

        <div className="panel stack">
          <strong className="row" style={{ alignItems: 'center', gap: 6 }}>
            <Bookmark size={16} /> 저장된 보기
          </strong>

          <div className="stack" style={{ gap: 4 }}>
            {views.length === 0 ? (
              <p className="muted" style={{ fontSize: 13 }}>
                저장된 보기가 없습니다.
              </p>
            ) : (
              views.map((view) => (
                <div
                  key={view.id}
                  className={`row${activeViewId === view.id ? ' selected' : ''}`}
                  style={{
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '4px 6px',
                    borderRadius: 6,
                  }}
                >
                  <button
                    type="button"
                    onClick={() => applySavedView(view)}
                    style={{ textAlign: 'left', flex: 1 }}
                  >
                    {view.name}
                  </button>
                  <button
                    type="button"
                    className="danger"
                    aria-label={`${view.name} 삭제`}
                    onClick={() => void handleDeleteView(view)}
                    disabled={saving}
                    style={{ padding: '2px 6px' }}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              ))
            )}
          </div>

          <form onSubmit={handleSaveView} className="stack" style={{ gap: 6 }}>
            <label htmlFor="catalog-view-name" className="muted" style={{ fontSize: 12 }}>
              현재 필터·정렬 저장
            </label>
            <input
              id="catalog-view-name"
              type="text"
              value={newViewName}
              onChange={(e) => setNewViewName(e.target.value)}
              placeholder="보기 이름 (예: 이번 주 마감)"
              maxLength={80}
            />
            <button type="submit" disabled={saving || !newViewName.trim()}>
              보기 저장
            </button>
          </form>
        </div>
      </aside>
      </ContextTray>

      <section className="stack scroll" aria-label="카탈로그 목록 및 속성 편집">
        <div className="panel stack">
          <div className="row" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
            <div>
              <h2 style={{ margin: 0 }}>노트 카탈로그</h2>
              <p className="muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
                {me.display_name}님 전용 비공개 계층·태그·상태·마감일 관리
              </p>
            </div>
            <button
              type="button"
              onClick={() => void loadAll(filters)}
              disabled={loading}
              aria-label="카탈로그 새로고침"
            >
              <RefreshCw size={14} style={{ verticalAlign: 'middle', marginRight: 4 }} />
              새로고침
            </button>
          </div>

          {error && (
            <div role="alert" className="panel danger">
              {error}
            </div>
          )}
          {notice && (
            <div role="status" aria-live="polite" className="panel muted">
              {notice}
            </div>
          )}

          <div className="row" style={{ alignItems: 'center', gap: 8 }}>
            <label htmlFor="catalog-search" className="sr-only">
              검색
            </label>
            <div className="row" style={{ alignItems: 'center', gap: 4, flex: '1 1 200px' }}>
              <Search size={15} className="muted" />
              <input
                id="catalog-search"
                type="search"
                value={filters.q}
                onChange={(e) => updateFilters({ q: e.target.value })}
                placeholder="제목 또는 태그 검색"
                style={{ flex: 1 }}
              />
            </div>

            <select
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
              aria-label="태그 필터"
              value={filters.tag}
              onChange={(e) => updateFilters({ tag: e.target.value })}
            >
              <option value="">모든 태그</option>
              {availableTags.map((tag) => (
                <option key={tag} value={tag}>
                  #{tag}
                </option>
              ))}
            </select>

            <select
              aria-label="마감일 필터"
              value={filters.due}
              onChange={(e) => updateFilters({ due: e.target.value as DueFilter })}
            >
              {(Object.keys(DUE_LABELS) as DueFilter[]).map((key) => (
                <option key={key} value={key}>
                  {DUE_LABELS[key]}
                </option>
              ))}
            </select>

            <select
              aria-label="정렬 기준"
              value={filters.sort}
              onChange={(e) => updateFilters({ sort: e.target.value as SortBy })}
            >
              {(Object.keys(SORT_LABELS) as SortBy[]).map((key) => (
                <option key={key} value={key}>
                  {SORT_LABELS[key]}
                </option>
              ))}
            </select>

            <label className="row" style={{ alignItems: 'center', gap: 4, fontSize: 13 }}>
              <input
                type="checkbox"
                checked={filters.includeTrashed}
                onChange={(e) => updateFilters({ includeTrashed: e.target.checked })}
              />
              휴지통 포함
            </label>

            <button
              type="button"
              onClick={() => {
                setActiveViewId(null);
                setFilters(DEFAULT_FILTERS);
              }}
            >
              <RotateCcw size={13} style={{ verticalAlign: 'middle', marginRight: 4 }} />
              초기화
            </button>
          </div>

          {scopedParentTitle && (
            <div className="row" style={{ alignItems: 'center', gap: 6, fontSize: 13 }}>
              <span className="muted">범위: {scopedParentTitle}</span>
              <button
                type="button"
                aria-label="범위 필터 해제"
                onClick={() => updateFilters({ parentScope: '' })}
                style={{ padding: '2px 6px' }}
              >
                <X size={12} />
              </button>
            </div>
          )}
        </div>

        <div className="panel stack">
          <div className="row" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
            <strong>목록 ({items.length})</strong>
            {loading && <span className="muted">불러오는 중...</span>}
          </div>

          {!loading && items.length === 0 ? (
            <p className="muted">조건에 맞는 노트가 없습니다.</p>
          ) : (
            <div className="stack" style={{ gap: 6 }}>
              {items.map((item) => {
                const isOverdue =
                  Boolean(item.due_date) &&
                  item.due_date! < today &&
                  item.status !== 'done' &&
                  item.status !== 'archived';
                const isSelected = selectedId === item.id;
                return (
                  <div
                    key={item.id}
                    className={`panel stack${isSelected ? ' selected' : ''}`}
                    style={{ gap: 6 }}
                  >
                    <div
                      className="row"
                      style={{ alignItems: 'center', justifyContent: 'space-between', gap: 8 }}
                    >
                      <button
                        type="button"
                        onClick={() => setSelectedId(item.id)}
                        style={{ fontWeight: 600, textAlign: 'left' }}
                      >
                        {item.title}
                      </button>
                      <div className="row" style={{ alignItems: 'center', gap: 8 }}>
                        <span className="muted" style={{ fontSize: 12 }}>
                          상태: {STATUS_LABELS[item.status]}
                        </span>
                        {item.due_date && (
                          <span
                            className={isOverdue ? 'danger' : 'muted'}
                            style={{ fontSize: 12 }}
                          >
                            <Calendar size={12} style={{ verticalAlign: 'middle', marginRight: 3 }} />
                            {item.due_date}
                          </span>
                        )}
                        <a href={`#문서/${item.id}`} aria-label={`${item.title} 문서 열기`}>
                          <ExternalLink size={13} style={{ verticalAlign: 'middle', marginRight: 3 }} />
                          문서 열기
                        </a>
                      </div>
                    </div>

                    <div className="row" style={{ alignItems: 'center', gap: 8, fontSize: 12 }}>
                      {item.parent_title && (
                        <span className="muted">상위: {item.parent_title}</span>
                      )}
                      <span className="muted">순서: {item.position}</span>
                      {item.trashed && <span className="danger">휴지통</span>}
                      {item.tags.map((tag) => (
                        <button
                          key={tag}
                          type="button"
                          onClick={() => updateFilters({ tag })}
                          style={{ fontSize: 11, padding: '2px 6px' }}
                        >
                          <Tag size={11} style={{ verticalAlign: 'middle', marginRight: 2 }} />
                          {tag}
                        </button>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {selectedItem && (
          <form onSubmit={handleSaveProperties} className="panel stack">
            <div className="row" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
              <strong>속성 편집: {selectedItem.title}</strong>
              <a href={`#문서/${selectedItem.id}`}>
                <ExternalLink size={13} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                #문서 페이지로 이동
              </a>
            </div>

            <div className="row" style={{ gap: 12 }}>
              <label className="stack" style={{ gap: 4, flex: '1 1 200px' }}>
                <span>상위 노트</span>
                <select
                  value={editParentId}
                  onChange={(e) => setEditParentId(e.target.value)}
                >
                  <option value="">(최상위 노트)</option>
                  {treeItems
                    .filter((cand) => !cand.trashed && !disallowedParents.has(cand.id))
                    .map((cand) => (
                      <option key={cand.id} value={cand.id}>
                        {cand.title}
                      </option>
                    ))}
                </select>
              </label>

              <label className="stack" style={{ gap: 4, width: 120 }}>
                <span>정렬 순서</span>
                <input
                  type="number"
                  min={0}
                  max={1000000}
                  value={editPosition}
                  onChange={(e) => setEditPosition(e.target.value)}
                />
              </label>

              <label className="stack" style={{ gap: 4, width: 140 }}>
                <span>상태</span>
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

              <label className="stack" style={{ gap: 4, width: 170 }}>
                <span>마감일</span>
                <div className="row" style={{ gap: 4 }}>
                  <input
                    type="date"
                    value={editDueDate}
                    onChange={(e) => setEditDueDate(e.target.value)}
                    style={{ flex: 1 }}
                  />
                  {editDueDate && (
                    <button
                      type="button"
                      aria-label="마감일 지우기"
                      onClick={() => setEditDueDate('')}
                    >
                      <X size={13} />
                    </button>
                  )}
                </div>
              </label>
            </div>

            <div className="stack" style={{ gap: 6 }}>
              <span>태그 (최대 20개)</span>
              <div className="row" style={{ gap: 6 }}>
                {editTags.map((tag) => (
                  <span key={tag} className="row panel" style={{ padding: '2px 8px', gap: 4, alignItems: 'center' }}>
                    #{tag}
                    <button
                      type="button"
                      aria-label={`태그 ${tag} 제거`}
                      onClick={() => setEditTags((prev) => prev.filter((t) => t !== tag))}
                      style={{ padding: 0 }}
                    >
                      <X size={12} />
                    </button>
                  </span>
                ))}
              </div>
              <div className="row" style={{ gap: 6 }}>
                <input
                  type="text"
                  value={tagDraft}
                  onChange={(e) => setTagDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addDraftTags();
                    }
                  }}
                  placeholder="쉼표로 구분해 태그 추가 (예: 업무, 긴급)"
                  style={{ flex: 1 }}
                />
                <button type="button" onClick={addDraftTags} disabled={!tagDraft.trim()}>
                  태그 추가
                </button>
              </div>
            </div>

            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <button
                type="button"
                className="danger"
                onClick={() => void handleResetProperties()}
                disabled={saving}
              >
                카탈로그 초기화
              </button>
              <button type="submit" className="primary" disabled={saving}>
                {saving ? '저장 중...' : '속성 저장'}
              </button>
            </div>
          </form>
        )}
      </section>
    </div>
  );
}
