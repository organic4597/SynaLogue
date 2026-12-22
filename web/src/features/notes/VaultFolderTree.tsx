import React, { useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Crosshair,
  FileText,
  Folder,
  FolderOpen,
  FolderTree,
  List,
  Lock,
  Trash2,
  Users,
} from 'lucide-react';
import type { Note } from './Editor';

interface FolderNode {
  kind: 'folder';
  key: string;
  name: string;
  folders: Map<string, FolderNode>;
  files: FileNode[];
  noteCount: number;
}

interface FileNode {
  kind: 'file';
  note: Note;
  displayName: string;
  fullPath: string;
}

interface VaultFolderTreeProps {
  notes: Note[];
  selectedId: string | null;
  searchQuery: string;
  drafts: Record<string, string>;
  conflictPrefix: string;
  externalExpandFolder?: string | null;
  onSelectNote: (note: Note) => void;
  className?: string;
}

const collator = new Intl.Collator('ko', { numeric: true, sensitivity: 'base' });

function stripMdExt(name: string): string {
  return name.replace(/\.[Mm][Dd]$/, '');
}

function getFolderSegments(note: Note): { folders: string[]; displayName: string; fullPath: string } {
  const raw = note.vault_path?.trim();
  if (!raw) {
    const title = note.title?.trim() || '(제목 없음)';
    return { folders: [], displayName: title, fullPath: title };
  }
  const segs = raw.split('/').filter(Boolean);
  if (segs.length <= 1) {
    const leaf = stripMdExt(segs[0] || note.title || '(제목 없음)');
    return { folders: [], displayName: leaf, fullPath: raw };
  }
  const leaf = stripMdExt(segs[segs.length - 1]);
  return {
    folders: segs.slice(0, -1),
    displayName: leaf || note.title || '(제목 없음)',
    fullPath: raw,
  };
}

function buildTree(notes: Note[]): FolderNode {
  const root: FolderNode = {
    kind: 'folder',
    key: '',
    name: '',
    folders: new Map(),
    files: [],
    noteCount: 0,
  };

  for (const note of notes) {
    const { folders, displayName, fullPath } = getFolderSegments(note);
    let cur = root;
    cur.noteCount += 1;
    let prefix = '';
    for (const seg of folders) {
      prefix = prefix ? `${prefix}/${seg}` : seg;
      let child = cur.folders.get(seg);
      if (!child) {
        child = {
          kind: 'folder',
          key: prefix,
          name: seg,
          folders: new Map(),
          files: [],
          noteCount: 0,
        };
        cur.folders.set(seg, child);
      }
      child.noteCount += 1;
      cur = child;
    }
    cur.files.push({ kind: 'file', note, displayName, fullPath });
  }

  return root;
}

function collectAllFolderKeys(node: FolderNode, out: string[] = []): string[] {
  for (const child of node.folders.values()) {
    out.push(child.key);
    collectAllFolderKeys(child, out);
  }
  return out;
}

export function getAncestorFolders(vaultPath?: string | null): string[] {
  if (!vaultPath) return [];
  const segs = vaultPath.split('/').filter(Boolean);
  if (segs.length <= 1) return [];
  const out: string[] = [];
  let acc = '';
  for (let i = 0; i < segs.length - 1; i++) {
    acc = acc ? `${acc}/${segs[i]}` : segs[i];
    out.push(acc);
  }
  return out;
}

export function VaultFolderTree({
  notes,
  selectedId,
  searchQuery,
  drafts,
  conflictPrefix,
  externalExpandFolder,
  onSelectNote,
  className = '',
}: VaultFolderTreeProps) {
  const [explorerMode, setExplorerMode] = useState<'tree' | 'flat'>('tree');
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());

  const tree = useMemo(() => buildTree(notes), [notes]);
  const hasAnyFolders = tree.folders.size > 0;
  const effectiveMode = hasAnyFolders ? explorerMode : 'flat';
  const searching = searchQuery.trim().length > 0;

  // Auto-expand ancestor folders of the currently selected note
  useEffect(() => {
    if (!selectedId) return;
    const target = notes.find((n) => n.id === selectedId);
    if (!target?.vault_path) return;
    const ancestors = getAncestorFolders(target.vault_path);
    if (ancestors.length === 0) return;
    setExpanded((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const a of ancestors) {
        if (!next.has(a)) {
          next.add(a);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [selectedId, notes]);

  // Expand a specific folder when clicked in editor breadcrumb
  useEffect(() => {
    if (!externalExpandFolder) return;
    const segs = externalExpandFolder.split('/').filter(Boolean);
    setExpanded((prev) => {
      const next = new Set(prev);
      let acc = '';
      for (const seg of segs) {
        acc = acc ? `${acc}/${seg}` : seg;
        next.add(acc);
      }
      return next;
    });
    setExplorerMode('tree');
  }, [externalExpandFolder]);

  const toggleFolder = (key: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const expandAll = () => {
    setExpanded(new Set(collectAllFolderKeys(tree)));
  };

  const collapseAll = () => {
    setExpanded(new Set());
  };

  const revealSelected = () => {
    if (!selectedId) return;
    const target = notes.find((n) => n.id === selectedId);
    if (target?.vault_path) {
      const ancestors = getAncestorFolders(target.vault_path);
      setExpanded((prev) => new Set([...prev, ...ancestors]));
    }
    requestAnimationFrame(() => {
      const el = document.querySelector(`[data-vault-note-id="${CSS.escape(selectedId)}"]`);
      el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
  };

  const renderFileRow = (file: FileNode, depth: number) => {
    const n = file.note;
    const isSelected = n.id === selectedId;
    const hasConflict = Boolean(drafts[`${conflictPrefix}${n.id}`]);
    const clampedDepth = Math.min(depth, 6);

    return (
      <button
        key={n.id}
        type="button"
        data-vault-note-id={n.id}
        className={`vault-tree-row vault-tree-file${isSelected ? ' is-selected' : ''}`}
        style={{ paddingLeft: `${8 + clampedDepth * 14}px` }}
        title={file.fullPath}
        onClick={() => onSelectNote(n)}
      >
        <FileText size={13} className="vault-tree-icon vault-tree-file-icon" aria-hidden="true" />
        <span className="vault-tree-label">{file.displayName}</span>
        {hasConflict && (
          <span className="vault-tree-dot is-danger" title="충돌 복구 초안 있음" aria-label="충돌" />
        )}
        {!n.owner && (
          <Users size={11} className="vault-tree-meta-icon" aria-label="공유됨" />
        )}
        {n.approval_required && (
          <Lock size={11} className="vault-tree-meta-icon is-warn" aria-label="승인 필요" />
        )}
        {n.trashed && (
          <Trash2 size={11} className="vault-tree-meta-icon is-danger" aria-label="휴지통" />
        )}
      </button>
    );
  };

  const renderFolderChildren = (node: FolderNode, depth: number): React.ReactNode => {
    const sortedFolders = Array.from(node.folders.values()).sort((a, b) =>
      collator.compare(a.name, b.name),
    );
    const sortedFiles = [...node.files].sort((a, b) =>
      collator.compare(a.displayName, b.displayName),
    );

    return (
      <>
        {sortedFolders.map((folder) => {
          const isOpen = searching || expanded.has(folder.key);
          const clampedDepth = Math.min(depth, 6);
          return (
            <div key={folder.key} className="vault-tree-branch" role="treeitem" aria-expanded={isOpen}>
              <button
                type="button"
                className="vault-tree-row vault-tree-folder"
                style={{ paddingLeft: `${6 + clampedDepth * 14}px` }}
                title={`${folder.key} (${folder.noteCount})`}
                onClick={() => toggleFolder(folder.key)}
              >
                {isOpen ? (
                  <ChevronDown size={13} className="vault-tree-chevron" aria-hidden="true" />
                ) : (
                  <ChevronRight size={13} className="vault-tree-chevron" aria-hidden="true" />
                )}
                {isOpen ? (
                  <FolderOpen size={14} className="vault-tree-icon vault-tree-folder-icon" aria-hidden="true" />
                ) : (
                  <Folder size={14} className="vault-tree-icon vault-tree-folder-icon" aria-hidden="true" />
                )}
                <span className="vault-tree-label">{folder.name}</span>
                <span className="vault-tree-count">{folder.noteCount}</span>
              </button>
              {isOpen && (
                <div className="vault-tree-children" role="group">
                  {renderFolderChildren(folder, depth + 1)}
                </div>
              )}
            </div>
          );
        })}
        {sortedFiles.map((file) => renderFileRow(file, depth))}
      </>
    );
  };

  return (
    <div className={`vault-explorer${className ? ` ${className}` : ''}`}>
      {hasAnyFolders && (
        <div className="vault-explorer-bar" aria-label="파일 탐색기 도구">
          <div className="vault-explorer-seg" role="group" aria-label="보기 형식">
            <button
              type="button"
              className={`vault-tool-btn${effectiveMode === 'tree' ? ' is-active' : ''}`}
              onClick={() => setExplorerMode('tree')}
              title="폴더 트리 보기"
              aria-label="폴더 트리 보기"
            >
              <FolderTree size={13} aria-hidden="true" />
              <span>트리</span>
            </button>
            <button
              type="button"
              className={`vault-tool-btn${effectiveMode === 'flat' ? ' is-active' : ''}`}
              onClick={() => setExplorerMode('flat')}
              title="최근 수정순 목록"
              aria-label="최근 수정순 목록"
            >
              <List size={13} aria-hidden="true" />
              <span>최신</span>
            </button>
          </div>
          {effectiveMode === 'tree' && (
            <div className="vault-explorer-actions">
              <button
                type="button"
                className="vault-tool-icon"
                onClick={revealSelected}
                title="현재 열린 문서 위치로 이동"
                aria-label="현재 열린 문서 위치로 이동"
              >
                <Crosshair size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="vault-tool-icon"
                onClick={expandAll}
                title="모든 폴더 펼치기"
                aria-label="모든 폴더 펼치기"
              >
                <ChevronsUpDown size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="vault-tool-icon"
                onClick={collapseAll}
                title="모든 폴더 접기"
                aria-label="모든 폴더 접기"
              >
                <ChevronsDownUp size={13} aria-hidden="true" />
              </button>
            </div>
          )}
        </div>
      )}

      <div className="vault-tree-scroll" role="tree" aria-label="볼트 폴더 및 문서 계층">
        {effectiveMode === 'tree' ? (
          renderFolderChildren(tree, 0)
        ) : (
          notes.map((n) => {
            const { displayName, fullPath } = getFolderSegments(n);
            return renderFileRow({ kind: 'file', note: n, displayName, fullPath }, 0);
          })
        )}
      </div>
    </div>
  );
}
