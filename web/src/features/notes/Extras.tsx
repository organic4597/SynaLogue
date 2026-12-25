import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from 'react';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Download,
  Eye,
  FileText,
  GitPullRequest,
  HardDrive,
  Paperclip,
  RefreshCw,
  Share2,
  ShieldCheck,
  Trash2,
  Upload,
  UserPlus,
  X,
} from 'lucide-react';
import { api, type Me } from '../../lib/api';
import { SkeletonList } from '../../app/Skeleton';
import { confirmDialog } from '../../lib/confirmDialog';
import { canPreview, previewFile } from '../../lib/filePreview';

type NoteContext = {
  id: string;
  owner: boolean;
  trashed: boolean;
  can_edit: boolean;
  approval_required: boolean;
  body: string;
};

type ExtrasProps = {
  me: Me;
  note: NoteContext;
  refresh: () => void;
  proposalRevision: number;
};

type AttachmentItem = {
  id: string;
  note_id: string;
  filename: string;
  content_type: string;
  size_bytes: number;
  created_at: string;
  uploader_username: string | null;
  uploader_display_name: string | null;
};

type StorageQuota = {
  quota_bytes: number;
  used_bytes: number;
  reserved_bytes: number;
  remaining_bytes: number;
  max_file_bytes: number;
};

type AttachmentsResponse = {
  attachments: AttachmentItem[];
  quota: StorageQuota | null;
};

type UploadAttachmentResponse = {
  attachment: AttachmentItem;
  quota: StorageQuota | null;
};

type DeleteAttachmentResponse = {
  deleted: boolean;
  id: string;
  quota: StorageQuota | null;
};

type ShareItem = {
  user_id: string;
  username: string;
  edit: boolean;
  expires_at?: string | null;
};

type ProposalItem = {
  id: string;
  title: string;
  body: string;
  version: number;
  mine: boolean;
};

type DiffLine = {
  kind: 'same' | 'add' | 'del';
  text: string;
};

function formatShareExpiry(value: string | null | undefined): string {
  if (!value) return '무기한';
  const expires = new Date(value);
  if (Number.isNaN(expires.getTime())) return '만료 시각 확인 불가';
  const remainingMs = expires.getTime() - Date.now();
  if (remainingMs <= 0) return '만료됨';
  const hours = Math.ceil(remainingMs / 3_600_000);
  return `${expires.toLocaleString('ko-KR')} 만료 · ${hours}시간 남음`;
}

function shareExpiryKind(value: string | null | undefined): 'none' | 'expired' | 'soon' | 'active' {
  if (!value) return 'none';
  const expires = new Date(value);
  if (Number.isNaN(expires.getTime())) return 'active';
  const remainingMs = expires.getTime() - Date.now();
  if (remainingMs <= 0) return 'expired';
  if (remainingMs <= 24 * 3_600_000) return 'soon';
  return 'active';
}

const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
const MAX_DIFF_LINES = 400;

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / 1024 ** exp;
  return `${exp === 0 ? Math.round(val) : val.toFixed(val >= 100 ? 0 : 1)} ${units[exp]}`;
}

function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat('ko-KR', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

function extractErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message;
  return fallback;
}

async function parseFetchError(res: Response, fallback: string): Promise<string> {
  try {
    const text = await res.text();
    if (!text) return fallback;
    try {
      const parsed = JSON.parse(text) as { error?: unknown; message?: unknown };
      if (typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error;
      if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message;
    } catch {
      if (text.trim().length < 240) return text.trim();
    }
  } catch {
    // ignore stream read errors
  }
  return fallback;
}

function buildLineDiff(beforeText: string, afterText: string): { lines: DiffLine[]; truncated: boolean } {
  const a = beforeText === '' ? [] : beforeText.split('\n');
  const b = afterText === '' ? [] : afterText.split('\n');

  if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES) {
    const lines: DiffLine[] = [
      ...a.slice(0, 120).map((text): DiffLine => ({ kind: 'del', text })),
      ...b.slice(0, 120).map((text): DiffLine => ({ kind: 'add', text })),
    ];
    return { lines, truncated: true };
  }

  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));

  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (a[i] === b[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
  }

  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      lines.push({ kind: 'same', text: a[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      lines.push({ kind: 'del', text: a[i] });
      i += 1;
    } else {
      lines.push({ kind: 'add', text: b[j] });
      j += 1;
    }
  }
  while (i < m) {
    lines.push({ kind: 'del', text: a[i] });
    i += 1;
  }
  while (j < n) {
    lines.push({ kind: 'add', text: b[j] });
    j += 1;
  }

  return { lines, truncated: false };
}

export default function Extras({ me, note, refresh, proposalRevision }: ExtrasProps) {
  const baseId = useId();
  const activeNoteIdRef = useRef<string>(note.id);
  activeNoteIdRef.current = note.id;

  const attSeqRef = useRef(0);
  const shareSeqRef = useRef(0);
  const propSeqRef = useRef(0);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const downloadAbortRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const deleteTriggerRefs = useRef(new Map<string, HTMLButtonElement>());
  const deleteConfirmRef = useRef<HTMLButtonElement | null>(null);

  const [openAttachments, setOpenAttachments] = useState(true);
  const [openShares, setOpenShares] = useState(false);
  const [openProposals, setOpenProposals] = useState(false);

  // Attachments state
  const [attachments, setAttachments] = useState<AttachmentItem[]>([]);
  const [quota, setQuota] = useState<StorageQuota | null>(null);
  const [attLoading, setAttLoading] = useState(false);
  const [attError, setAttError] = useState<string | null>(null);
  const [attNotice, setAttNotice] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Shares state
  const [shares, setShares] = useState<ShareItem[]>([]);
  const [sharesLoading, setSharesLoading] = useState(false);
  const [sharesError, setSharesError] = useState<string | null>(null);
  const [sharesNotice, setSharesNotice] = useState<string | null>(null);
  const [shareUsername, setShareUsername] = useState('');
  const [shareEdit, setShareEdit] = useState(false);
  const [shareHours, setShareHours] = useState('');
  const [shareSubmitting, setShareSubmitting] = useState(false);
  const [revokingUserId, setRevokingUserId] = useState<string | null>(null);

  // Proposals state
  const [proposals, setProposals] = useState<ProposalItem[]>([]);
  const [proposalsLoading, setProposalsLoading] = useState(false);
  const [proposalsError, setProposalsError] = useState<string | null>(null);
  const [proposalsNotice, setProposalsNotice] = useState<string | null>(null);
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [viewModeByProposal, setViewModeByProposal] = useState<Record<string, 'diff' | 'full'>>({});

  const loadAttachments = useCallback(async () => {
    const targetNoteId = note.id;
    const seq = ++attSeqRef.current;

    if (note.trashed) {
      setAttachments([]);
      setQuota(null);
      setAttLoading(false);
      setAttError(null);
      return;
    }

    setAttLoading(true);
    setAttError(null);
    try {
      const res = await api<AttachmentsResponse>(
        `/notes/${encodeURIComponent(targetNoteId)}/attachments`,
      );
      if (activeNoteIdRef.current !== targetNoteId || seq !== attSeqRef.current) return;
      setAttachments(Array.isArray(res?.attachments) ? res.attachments : []);
      setQuota(res?.quota ?? null);
    } catch (err) {
      if (activeNoteIdRef.current !== targetNoteId || seq !== attSeqRef.current) return;
      setAttachments([]);
      setQuota(null);
      setAttError(extractErrorMessage(err, '첨부파일 목록을 불러오지 못했습니다.'));
    } finally {
      if (activeNoteIdRef.current === targetNoteId && seq === attSeqRef.current) {
        setAttLoading(false);
      }
    }
  }, [note.id, note.trashed]);

  const loadShares = useCallback(async () => {
    const targetNoteId = note.id;
    const seq = ++shareSeqRef.current;

    if (!note.owner || note.trashed) {
      setShares([]);
      setSharesLoading(false);
      setSharesError(null);
      return;
    }

    setSharesLoading(true);
    setSharesError(null);
    try {
      const res = await api<ShareItem[]>(
        `/notes/${encodeURIComponent(targetNoteId)}/shares?include_expiry=true`,
      );
      if (activeNoteIdRef.current !== targetNoteId || seq !== shareSeqRef.current) return;
      setShares(Array.isArray(res) ? res : []);
    } catch (err) {
      if (activeNoteIdRef.current !== targetNoteId || seq !== shareSeqRef.current) return;
      setShares([]);
      setSharesError(extractErrorMessage(err, '공유 목록을 불러오지 못했습니다.'));
    } finally {
      if (activeNoteIdRef.current === targetNoteId && seq === shareSeqRef.current) {
        setSharesLoading(false);
      }
    }
  }, [note.id, note.owner, note.trashed]);

  const loadProposals = useCallback(async () => {
    const targetNoteId = note.id;
    const seq = ++propSeqRef.current;

    if (note.trashed) {
      setProposals([]);
      setProposalsLoading(false);
      setProposalsError(null);
      return;
    }

    setProposalsLoading(true);
    setProposalsError(null);
    try {
      const res = await api<ProposalItem[]>(
        `/notes/${encodeURIComponent(targetNoteId)}/proposals`,
      );
      if (activeNoteIdRef.current !== targetNoteId || seq !== propSeqRef.current) return;
      setProposals(Array.isArray(res) ? res : []);
    } catch (err) {
      if (activeNoteIdRef.current !== targetNoteId || seq !== propSeqRef.current) return;
      setProposals([]);
      setProposalsError(extractErrorMessage(err, '수정 제안 목록을 불러오지 못했습니다.'));
    } finally {
      if (activeNoteIdRef.current === targetNoteId && seq === propSeqRef.current) {
        setProposalsLoading(false);
      }
    }
  }, [note.id, note.trashed]);

  // Reset all note-scoped state immediately when switching notes to prevent stale data flashes.
  useEffect(() => {
    attSeqRef.current += 1;
    shareSeqRef.current += 1;
    propSeqRef.current += 1;
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = null;
    downloadAbortRef.current?.abort();
    downloadAbortRef.current = null;

    setAttachments([]);
    setQuota(null);
    setAttError(null);
    setAttNotice(null);
    setSelectedFile(null);
    setUploading(false);
    setDownloadingId(null);
    setConfirmDeleteId(null);
    setDeletingId(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }

    setShares([]);
    setSharesError(null);
    setSharesNotice(null);
    setShareUsername('');
    setShareEdit(false);
    setShareHours('');
    setShareSubmitting(false);
    setRevokingUserId(null);

    setProposals([]);
    setProposalsError(null);
    setProposalsNotice(null);
    setDecidingId(null);
    setViewModeByProposal({});
  }, [note.id]);

  useEffect(() => {
    void loadAttachments();
  }, [loadAttachments]);

  useEffect(() => {
    if (!attNotice) return;
    const timer = window.setTimeout(() => setAttNotice(null), 5000);
    return () => window.clearTimeout(timer);
  }, [attNotice]);

  useEffect(() => {
    if (!sharesNotice) return;
    const timer = window.setTimeout(() => setSharesNotice(null), 5000);
    return () => window.clearTimeout(timer);
  }, [sharesNotice]);

  useEffect(() => {
    if (!proposalsNotice) return;
    const timer = window.setTimeout(() => setProposalsNotice(null), 5000);
    return () => window.clearTimeout(timer);
  }, [proposalsNotice]);

  useEffect(() => {
    const refreshQuota = () => void loadAttachments();
    window.addEventListener('profile-updated', refreshQuota);
    return () => window.removeEventListener('profile-updated', refreshQuota);
  }, [loadAttachments]);

  useEffect(() => {
    if (!confirmDeleteId) return;
    const frame = requestAnimationFrame(() => deleteConfirmRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [confirmDeleteId]);

  const closeDeleteConfirm = (attachmentId: string) => {
    setConfirmDeleteId(null);
    requestAnimationFrame(() => deleteTriggerRefs.current.get(attachmentId)?.focus());
  };

  useEffect(() => {
    void loadShares();
  }, [loadShares]);

  useEffect(() => {
    void loadProposals();
  }, [loadProposals, proposalRevision]);

  useEffect(() => {
    return () => {
      uploadAbortRef.current?.abort();
      downloadAbortRef.current?.abort();
    };
  }, []);

  const quotaPercent = useMemo(() => {
    if (!quota || quota.quota_bytes <= 0) return 0;
    const occupied = quota.used_bytes + quota.reserved_bytes;
    return Math.min(100, Math.max(0, Math.round((occupied / quota.quota_bytes) * 100)));
  }, [quota]);

  const reviewableCount = useMemo(
    () => proposals.filter((p) => !p.mine && note.can_edit && !note.trashed).length,
    [proposals, note.can_edit, note.trashed],
  );

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    setAttError(null);
    setAttNotice(null);
    const file = e.target.files?.[0] ?? null;
    if (!file) {
      setSelectedFile(null);
      return;
    }
    const maxFileBytes = quota?.max_file_bytes ?? MAX_ATTACHMENT_BYTES;
    if (file.size > maxFileBytes) {
      setSelectedFile(null);
      e.target.value = '';
      setAttError(`파일 크기가 최대 한도(${formatBytes(maxFileBytes)})를 초과합니다.`);
      return;
    }
    if (quota && file.size > quota.remaining_bytes) {
      setSelectedFile(null);
      e.target.value = '';
      setAttError(
        `남은 저장 용량(${formatBytes(quota.remaining_bytes)})이 부족하여 업로드할 수 없습니다.`,
      );
      return;
    }
    setSelectedFile(file);
  };

  const handleUpload = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!note.owner || note.trashed || !selectedFile || uploading) return;

    const targetNoteId = note.id;
    const maxFileBytes = quota?.max_file_bytes ?? MAX_ATTACHMENT_BYTES;
    if (selectedFile.size > maxFileBytes) {
      setAttError(`파일 크기는 최대 ${formatBytes(maxFileBytes)}까지 업로드할 수 있습니다.`);
      return;
    }

    const controller = new AbortController();
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = controller;

    setUploading(true);
    setAttError(null);
    setAttNotice(null);

    try {
      const formData = new FormData();
      formData.append('file', selectedFile, selectedFile.name);

      // Same-origin fetch with required X-SynaLogue: 1 and NO manual Content-Type header.
      const res = await fetch(`/api/v1/notes/${encodeURIComponent(targetNoteId)}/attachments`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'X-SynaLogue': '1',
        },
        body: formData,
        signal: controller.signal,
      });

      if (activeNoteIdRef.current !== targetNoteId) return;

      if (!res.ok) {
        const message = await parseFetchError(res, '파일 업로드에 실패했습니다.');
        if (activeNoteIdRef.current !== targetNoteId) return;
        setAttError(message);
        return;
      }

      const payload = (await res.json()) as UploadAttachmentResponse;
      if (activeNoteIdRef.current !== targetNoteId) return;

      if (payload.attachment) {
        setAttachments((prev) => [
          payload.attachment,
          ...prev.filter((item) => item.id !== payload.attachment.id),
        ]);
      }
      if (payload.quota !== undefined) {
        setQuota(payload.quota);
      }
      window.dispatchEvent(new Event('profile-updated'));
      setSelectedFile(null);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
      setAttNotice(`"${payload.attachment?.filename ?? selectedFile.name}" 파일을 업로드했습니다.`);
    } catch (err) {
      if (controller.signal.aborted || activeNoteIdRef.current !== targetNoteId) return;
      setAttError(extractErrorMessage(err, '파일 업로드 중 오류가 발생했습니다.'));
    } finally {
      if (uploadAbortRef.current === controller) {
        uploadAbortRef.current = null;
      }
      if (activeNoteIdRef.current === targetNoteId) {
        setUploading(false);
      }
    }
  };

  const handleDownload = async (item: AttachmentItem) => {
    if (note.trashed || downloadingId) return;

    const targetNoteId = note.id;
    const controller = new AbortController();
    downloadAbortRef.current?.abort();
    downloadAbortRef.current = controller;

    setDownloadingId(item.id);
    setAttError(null);

    try {
      const res = await fetch(
        `/api/v1/notes/${encodeURIComponent(targetNoteId)}/attachments/${encodeURIComponent(item.id)}`,
        {
          method: 'GET',
          credentials: 'same-origin',
          headers: {
            'X-SynaLogue': '1',
          },
          signal: controller.signal,
        },
      );

      if (activeNoteIdRef.current !== targetNoteId) return;

      if (!res.ok) {
        const message = await parseFetchError(res, '파일 다운로드에 실패했습니다.');
        if (activeNoteIdRef.current !== targetNoteId) return;
        setAttError(message);
        return;
      }

      const blob = await res.blob();
      if (activeNoteIdRef.current !== targetNoteId) return;

      const objectUrl = URL.createObjectURL(blob);
      try {
        const anchor = document.createElement('a');
        anchor.href = objectUrl;
        anchor.download = item.filename || 'attachment.bin';
        anchor.rel = 'noopener noreferrer';
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
      } finally {
        window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
      }
    } catch (err) {
      if (controller.signal.aborted || activeNoteIdRef.current !== targetNoteId) return;
      setAttError(extractErrorMessage(err, '파일 다운로드 중 오류가 발생했습니다.'));
    } finally {
      if (downloadAbortRef.current === controller) {
        downloadAbortRef.current = null;
      }
      if (activeNoteIdRef.current === targetNoteId) {
        setDownloadingId(null);
      }
    }
  };

  const handleDeleteAttachment = async (item: AttachmentItem) => {
    if (!note.owner || note.trashed || deletingId) return;

    const targetNoteId = note.id;
    setDeletingId(item.id);
    setAttError(null);
    setAttNotice(null);

    try {
      const res = await api<DeleteAttachmentResponse>(
        `/notes/${encodeURIComponent(targetNoteId)}/attachments/${encodeURIComponent(item.id)}`,
        'DELETE',
        undefined,
        { 'X-SynaLogue': '1' },
      );
      if (activeNoteIdRef.current !== targetNoteId) return;

      setAttachments((prev) => prev.filter((a) => a.id !== item.id));
      if (res?.quota !== undefined) {
        setQuota(res.quota);
      }
      setConfirmDeleteId(null);
      window.dispatchEvent(new Event('profile-updated'));
      setAttNotice(`"${item.filename}" 첨부파일을 삭제했습니다.`);
    } catch (err) {
      if (activeNoteIdRef.current !== targetNoteId) return;
      setAttError(extractErrorMessage(err, '첨부파일 삭제에 실패했습니다.'));
    } finally {
      if (activeNoteIdRef.current === targetNoteId) {
        setDeletingId(null);
      }
    }
  };

  const handleCreateShare = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!note.owner || note.trashed || shareSubmitting) return;

    const username = shareUsername.trim().toLowerCase();
    if (!username) {
      setSharesError('공유할 사용자명을 입력하세요.');
      return;
    }

    let parsedHours: number | null = null;
    const rawHours = shareHours.trim();
    if (rawHours !== '') {
      const num = Number(rawHours);
      if (!Number.isInteger(num) || num <= 0) {
        setSharesError('만료 시간은 1 이상의 정수로 입력하거나 비워두세요.');
        return;
      }
      parsedHours = num;
    }

    const targetNoteId = note.id;
    setShareSubmitting(true);
    setSharesError(null);
    setSharesNotice(null);

    try {
      await api(
        `/notes/${encodeURIComponent(targetNoteId)}/shares`,
        'POST',
        {
          username,
          edit: shareEdit,
          hours: parsedHours,
        },
      );
      if (activeNoteIdRef.current !== targetNoteId) return;

      setShareUsername('');
      setShareEdit(false);
      setShareHours('');
      setSharesNotice(`@${username} 사용자에게 노트를 공유했습니다.`);
      await loadShares();
      if (activeNoteIdRef.current === targetNoteId) {
        refresh();
      }
    } catch (err) {
      if (activeNoteIdRef.current !== targetNoteId) return;
      setSharesError(extractErrorMessage(err, '공유 설정에 실패했습니다.'));
    } finally {
      if (activeNoteIdRef.current === targetNoteId) {
        setShareSubmitting(false);
      }
    }
  };

  const handleRevokeShare = async (share: ShareItem) => {
    if (!note.owner || note.trashed || revokingUserId) return;
    if (
      !(await confirmDialog({
        title: '공유 해제',
        message: `@${share.username} 사용자의 공유를 해제할까요? 해제하면 해당 사용자의 접근이 즉시 차단됩니다.`,
        confirmLabel: '공유 해제',
        danger: true,
      }))
    ) {
      return;
    }

    const targetNoteId = note.id;
    setRevokingUserId(share.user_id);
    setSharesError(null);
    setSharesNotice(null);

    try {
      await api(
        `/notes/${encodeURIComponent(targetNoteId)}/shares/${encodeURIComponent(share.user_id)}`,
        'DELETE',
      );
      if (activeNoteIdRef.current !== targetNoteId) return;

      setShares((prev) => prev.filter((item) => item.user_id !== share.user_id));
      setSharesNotice(`@${share.username} 사용자의 공유를 해제했습니다.`);
      refresh();
    } catch (err) {
      if (activeNoteIdRef.current !== targetNoteId) return;
      setSharesError(extractErrorMessage(err, '공유 해제에 실패했습니다.'));
    } finally {
      if (activeNoteIdRef.current === targetNoteId) {
        setRevokingUserId(null);
      }
    }
  };

  const handleDecideProposal = async (proposal: ProposalItem, approve: boolean) => {
    if (note.trashed || !note.can_edit || proposal.mine || decidingId) return;

    const targetNoteId = note.id;
    setDecidingId(proposal.id);
    setProposalsError(null);
    setProposalsNotice(null);

    try {
      await api(
        `/notes/${encodeURIComponent(targetNoteId)}/proposals/${encodeURIComponent(proposal.id)}`,
        'POST',
        { approve },
      );
      if (activeNoteIdRef.current !== targetNoteId) return;

      setProposals((prev) => prev.filter((item) => item.id !== proposal.id));
      setProposalsNotice(
        approve
          ? `"${proposal.title}" 수정 제안을 승인했습니다.`
          : `"${proposal.title}" 수정 제안을 반려했습니다.`,
      );
      refresh();
      await loadProposals();
    } catch (err) {
      if (activeNoteIdRef.current !== targetNoteId) return;
      setProposalsError(
        extractErrorMessage(
          err,
          approve ? '수정 제안 승인에 실패했습니다.' : '수정 제안 반려에 실패했습니다.',
        ),
      );
    } finally {
      if (activeNoteIdRef.current === targetNoteId) {
        setDecidingId(null);
      }
    }
  };

  const attPanelId = `${baseId}-attachments-panel`;
  const sharePanelId = `${baseId}-shares-panel`;
  const propPanelId = `${baseId}-proposals-panel`;
  const fileInputId = `${baseId}-file-input`;
  const shareUserInputId = `${baseId}-share-username`;
  const shareHoursInputId = `${baseId}-share-hours`;
  const shareEditInputId = `${baseId}-share-edit`;

  const sectionHeaderStyle = {
    width: '100%',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '0.5rem',
    background: 'transparent',
    border: 'none',
    padding: '0.25rem 0',
    cursor: 'pointer',
    textAlign: 'left' as const,
    color: 'inherit',
  };

  const badgeStyle = {
    fontSize: '0.75rem',
    padding: '0.1rem 0.45rem',
    borderRadius: '999px',
    border: '1px solid currentColor',
    opacity: 0.85,
  };

  return (
    <aside className="stack" aria-label="노트 부가 기능">
      {/* 1. Attachments Section */}
      <section id="note-attachments-section" tabIndex={-1} className="panel stack" aria-labelledby={`${attPanelId}-btn`}>
        <div className="row" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
          <button
            id={`${attPanelId}-btn`}
            type="button"
            aria-expanded={openAttachments}
            aria-controls={attPanelId}
            onClick={() => setOpenAttachments((v) => !v)}
            style={sectionHeaderStyle}
          >
            <span className="row" style={{ alignItems: 'center', gap: '0.4rem' }}>
              {openAttachments ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
              <Paperclip size={16} aria-hidden="true" />
              <strong>첨부파일</strong>
              <span className="muted" style={badgeStyle}>
                {attachments.length}개
              </span>
            </span>
          </button>
          {openAttachments && !note.trashed && (
            <button
              type="button"
              onClick={() => void loadAttachments()}
              disabled={attLoading}
              aria-label="첨부파일 새로고침"
              title="새로고침"
            >
              <RefreshCw size={14} aria-hidden="true" />
            </button>
          )}
        </div>

        {openAttachments && (
          <div id={attPanelId} className="stack">
            {note.trashed ? (
              <p className="muted" role="status">
                휴지통에 있는 노트에서는 첨부파일을 조회·업로드·삭제할 수 없습니다.
              </p>
            ) : (
              <>
                {note.owner && quota && (
                  <div className="stack" style={{ gap: '0.35rem' }}>
                    <div
                      className="row"
                      style={{
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        fontSize: '0.82rem',
                      }}
                    >
                      <span className="row" style={{ alignItems: 'center', gap: '0.35rem' }}>
                        <HardDrive size={14} aria-hidden="true" />
                        <span>
                          내 저장 용량: {formatBytes(quota.used_bytes + quota.reserved_bytes)} /{' '}
                          {formatBytes(quota.quota_bytes)} ({quotaPercent}%)
                        </span>
                      </span>
                      <span className="muted">
                        남은 용량 {formatBytes(quota.remaining_bytes)} · 파일당 최대{' '}
                        {formatBytes(quota.max_file_bytes)}
                      </span>
                    </div>
                    <div
                      role="progressbar"
                      aria-label="저장 용량 사용률"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={quotaPercent}
                      style={{
                        height: '6px',
                        width: '100%',
                        borderRadius: '999px',
                        backgroundColor: 'var(--syna-border-strong)',
                        overflow: 'hidden',
                      }}
                    >
                      <div
                        style={{
                          width: `${quotaPercent}%`,
                          height: '100%',
                          backgroundColor: quotaPercent >= 90 ? 'var(--syna-danger)' : 'var(--syna-accent)',
                          transition: 'width 150ms ease',
                        }}
                      />
                    </div>
                  </div>
                )}

                {note.owner ? (
                  <form onSubmit={(e) => void handleUpload(e)} className="row" style={{ alignItems: 'center', gap: '0.5rem' }}>
                    <input
                      ref={fileInputRef}
                      id={fileInputId}
                      type="file"
                      onChange={handleFileChange}
                      disabled={uploading}
                      aria-label="첨부파일 선택"
                      className="file-input-hidden"
                    />
                    <label htmlFor={fileInputId} className="file-picker-btn">
                      <Upload size={14} aria-hidden="true" /> 파일 선택
                    </label>
                    <span className="file-picker-name muted" aria-live="polite">
                      {selectedFile
                        ? `${selectedFile.name} (${formatBytes(selectedFile.size)})`
                        : '선택된 파일 없음'}
                    </span>
                    {selectedFile && (
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedFile(null);
                          if (fileInputRef.current) fileInputRef.current.value = '';
                        }}
                        style={{ fontSize: '0.78rem' }}
                      >
                        선택 해제
                      </button>
                    )}
                    <button
                      type="submit"
                      className="primary"
                      disabled={!selectedFile || uploading}
                      style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
                    >
                      <Upload size={14} aria-hidden="true" />
                      <span>{uploading ? '업로드 중...' : '업로드'}</span>
                    </button>
                  </form>
                ) : (
                  <p className="muted" style={{ fontSize: '0.85rem', margin: 0 }}>
                    첨부파일 업로드 및 삭제는 노트 소유자만 가능합니다.
                  </p>
                )}

                {attError && (
                  <div
                    role="alert"
                    className="row"
                    style={{ alignItems: 'center', gap: '0.4rem', color: 'var(--syna-danger)', fontSize: '0.85rem' }}
                  >
                    <AlertCircle size={15} aria-hidden="true" />
                    <span>{attError}</span>
                  </div>
                )}

                {attNotice && (
                  <p role="status" className="muted" style={{ fontSize: '0.85rem', margin: 0 }}>
                    {attNotice}
                  </p>
                )}

                {attLoading && attachments.length === 0 ? (
                  <SkeletonList rows={2} avatar={false} label="첨부파일을 불러오는 중…" />
                ) : attachments.length === 0 ? (
                  <p className="muted" style={{ fontSize: '0.85rem', margin: 0 }}>
                    첨부된 파일이 없습니다.
                  </p>
                ) : (
                  <ul
                    className="stack scroll"
                    style={{
                      listStyle: 'none',
                      padding: 0,
                      margin: 0,
                      maxHeight: '260px',
                      gap: '0.45rem',
                    }}
                  >
                    {attachments.map((att) => {
                      const isUploaderMe = att.uploader_username === me.username;
                      const uploaderLabel = att.uploader_display_name
                        ? `${att.uploader_display_name}${att.uploader_username ? ` (@${att.uploader_username})` : ''}`
                        : att.uploader_username
                          ? `@${att.uploader_username}`
                          : '알 수 없음';
                      const isDownloading = downloadingId === att.id;
                      const isDeleting = deletingId === att.id;
                      const isConfirming = confirmDeleteId === att.id;

                      return (
                        <li
                          key={att.id}
                          className="row"
                          style={{
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: '0.5rem',
                            padding: '0.5rem 0.6rem',
                            border: '1px solid var(--syna-border)',
                            borderRadius: '6px',
                          }}
                        >
                          <div style={{ flex: '1 1 200px', minWidth: 0 }}>
                            <div
                              className="row"
                              style={{ alignItems: 'center', gap: '0.35rem', flexWrap: 'nowrap' }}
                            >
                              <FileText size={15} aria-hidden="true" style={{ flexShrink: 0 }} />
                              <span
                                title={att.filename}
                                style={{
                                  fontWeight: 600,
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                {att.filename}
                              </span>
                            </div>
                            <div className="muted" style={{ fontSize: '0.78rem', marginTop: '0.15rem' }}>
                              {formatBytes(att.size_bytes)} · {att.content_type} · {uploaderLabel}
                              {isUploaderMe ? ' (나)' : ''} · {formatDateTime(att.created_at)}
                            </div>
                          </div>

                          <div className="row" style={{ alignItems: 'center', gap: '0.35rem' }}>
                            {canPreview(att.content_type) && (
                              <button
                                type="button"
                                className="file-preview-open"
                                onClick={() =>
                                  previewFile({
                                    url: `/api/v1/notes/${encodeURIComponent(note.id)}/attachments/${encodeURIComponent(att.id)}`,
                                    filename: att.filename,
                                    contentType: att.content_type,
                                    size: att.size_bytes,
                                    onDownload: () => void handleDownload(att),
                                  })
                                }
                                aria-label={`${att.filename} 미리보기`}
                                title="미리보기"
                              >
                                <Eye size={14} aria-hidden="true" />
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => void handleDownload(att)}
                              disabled={Boolean(downloadingId) || isDeleting}
                              aria-label={`${att.filename} 다운로드`}
                              style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}
                            >
                              <Download size={14} aria-hidden="true" />
                              <span>{isDownloading ? '받는 중...' : '다운로드'}</span>
                            </button>

                            {note.owner && !isConfirming && (
                              <button
                                type="button"
                                className="danger"
                                ref={(node) => {
                                  if (node) deleteTriggerRefs.current.set(att.id, node);
                                  else deleteTriggerRefs.current.delete(att.id);
                                }}
                                onClick={() => setConfirmDeleteId(att.id)}
                                disabled={Boolean(deletingId)}
                                aria-label={`${att.filename} 삭제`}
                                style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}
                              >
                                <Trash2 size={14} aria-hidden="true" />
                                <span>삭제</span>
                              </button>
                            )}

                            {note.owner && isConfirming && (
                              <div
                                className="row"
                                role="group"
                                aria-label={`${att.filename} 삭제 확인`}
                                style={{ alignItems: 'center', gap: '0.25rem' }}
                                onKeyDown={(event) => {
                                  if (event.key !== 'Escape') return;
                                  event.preventDefault();
                                  event.stopPropagation();
                                  closeDeleteConfirm(att.id);
                                }}
                              >
                                <button
                                  type="button"
                                  className="danger"
                                  ref={deleteConfirmRef}
                                  onClick={() => void handleDeleteAttachment(att)}
                                  disabled={isDeleting}
                                >
                                  {isDeleting ? '삭제 중...' : '삭제 확인'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => closeDeleteConfirm(att.id)}
                                  disabled={isDeleting}
                                >
                                  취소
                                </button>
                              </div>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </>
            )}
          </div>
        )}
      </section>

      {/* 2. Shares Section (UI for existing /notes/{id}/shares API) */}
      <section id="note-shares-section" tabIndex={-1} className="panel stack" aria-labelledby={`${sharePanelId}-btn`}>
        <div className="row" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
          <button
            id={`${sharePanelId}-btn`}
            type="button"
            aria-expanded={openShares}
            aria-controls={sharePanelId}
            onClick={() => setOpenShares((v) => !v)}
            style={sectionHeaderStyle}
          >
            <span className="row" style={{ alignItems: 'center', gap: '0.4rem' }}>
              {openShares ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
              <Share2 size={16} aria-hidden="true" />
              <strong>공유 관리</strong>
              {note.owner && (
                <span className="muted" style={badgeStyle}>
                  {shares.length}명
                </span>
              )}
            </span>
          </button>
          {openShares && note.owner && !note.trashed && (
            <button
              type="button"
              onClick={() => void loadShares()}
              disabled={sharesLoading}
              aria-label="공유 목록 새로고침"
              title="새로고침"
            >
              <RefreshCw size={14} aria-hidden="true" />
            </button>
          )}
        </div>

        {openShares && (
          <div id={sharePanelId} className="stack">
            {!note.owner ? (
              <p className="muted" style={{ fontSize: '0.85rem', margin: 0 }}>
                공유 설정은 노트 소유자만 조회하고 관리할 수 있습니다.
              </p>
            ) : note.trashed ? (
              <p className="muted" role="status" style={{ fontSize: '0.85rem', margin: 0 }}>
                휴지통에 있는 노트의 공유 설정은 변경할 수 없습니다.
              </p>
            ) : (
              <>
                <form
                  noValidate
                  onSubmit={(e) => void handleCreateShare(e)}
                  className="stack"
                  style={{ gap: '0.5rem' }}
                >
                  <div className="row" style={{ alignItems: 'flex-end', gap: '0.5rem' }}>
                    <div className="stack" style={{ gap: '0.2rem', flex: '1 1 150px' }}>
                      <label htmlFor={shareUserInputId} style={{ fontSize: '0.82rem' }}>
                        사용자명
                      </label>
                      <input
                        id={shareUserInputId}
                        type="text"
                        value={shareUsername}
                        onChange={(e) => setShareUsername(e.target.value)}
                        placeholder="예: alice"
                        autoComplete="off"
                        disabled={shareSubmitting}
                      />
                    </div>

                    <div className="stack" style={{ gap: '0.2rem', flex: '0 1 150px' }}>
                      <label htmlFor={shareHoursInputId} style={{ fontSize: '0.82rem' }}>
                        만료 시간 (시간)
                      </label>
                      <input
                        id={shareHoursInputId}
                        type="number"
                        min={1}
                        step={1}
                        value={shareHours}
                        onChange={(e) => setShareHours(e.target.value)}
                        placeholder="무기한"
                        disabled={shareSubmitting}
                      />
                    </div>

                    <label
                      htmlFor={shareEditInputId}
                      className="row"
                      style={{ alignItems: 'center', gap: '0.35rem', paddingBottom: '0.35rem', cursor: 'pointer' }}
                    >
                      <input
                        id={shareEditInputId}
                        type="checkbox"
                        checked={shareEdit}
                        onChange={(e) => setShareEdit(e.target.checked)}
                        disabled={shareSubmitting}
                      />
                      <span style={{ fontSize: '0.85rem' }}>편집 허용</span>
                    </label>

                    <button
                      type="submit"
                      className="primary"
                      disabled={shareSubmitting || !shareUsername.trim()}
                      style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
                    >
                      <UserPlus size={14} aria-hidden="true" />
                      <span>{shareSubmitting ? '공유 중...' : '공유 추가'}</span>
                    </button>
                  </div>

                  <div className="row" style={{ alignItems: 'center', gap: '0.35rem', fontSize: '0.78rem' }}>
                    <Clock size={13} aria-hidden="true" className="muted" />
                    <span className="muted">빠른 만료 설정:</span>
                    {[
                      { label: '무기한', value: '' },
                      { label: '24시간', value: '24' },
                      { label: '72시간', value: '72' },
                      { label: '7일', value: '168' },
                    ].map((preset) => (
                      <button
                        key={preset.label}
                        type="button"
                        className={`quick-expiry-btn${shareHours === preset.value ? ' selected' : ''}`}
                        onClick={() => setShareHours(preset.value)}
                        disabled={shareSubmitting}
                        style={{ padding: '0.15rem 0.45rem', fontSize: '0.78rem' }}
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                </form>

                {sharesError && (
                  <div
                    role="alert"
                    className="row"
                    style={{ alignItems: 'center', gap: '0.4rem', color: 'var(--syna-danger)', fontSize: '0.85rem' }}
                  >
                    <AlertCircle size={15} aria-hidden="true" />
                    <span>{sharesError}</span>
                  </div>
                )}

                {sharesNotice && (
                  <p role="status" className="muted" style={{ fontSize: '0.85rem', margin: 0 }}>
                    {sharesNotice}
                  </p>
                )}

                {sharesLoading && shares.length === 0 ? (
                  <SkeletonList rows={2} label="공유 목록을 불러오는 중…" />
                ) : shares.length === 0 ? (
                  <p className="muted" style={{ fontSize: '0.85rem', margin: 0 }}>
                    현재 공유 중인 사용자가 없습니다.
                  </p>
                ) : (
                  <ul
                    className="stack scroll"
                    style={{
                      listStyle: 'none',
                      padding: 0,
                      margin: 0,
                      maxHeight: '220px',
                      gap: '0.4rem',
                    }}
                  >
                    {shares.map((share) => {
                      const isRevoking = revokingUserId === share.user_id;
                      return (
                        <li
                          key={share.user_id}
                          className="row"
                          style={{
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: '0.5rem',
                            padding: '0.45rem 0.6rem',
                            border: '1px solid var(--syna-border)',
                            borderRadius: '6px',
                          }}
                        >
                          <div className="row" style={{ alignItems: 'center', gap: '0.45rem' }}>
                            <strong>@{share.username}</strong>
                            <span className="muted" style={badgeStyle}>
                              {share.edit ? '편집 가능' : '읽기 전용'}
                            </span>
                            <span
                              className={`share-expiry-badge is-${shareExpiryKind(share.expires_at)}`}
                              title={share.expires_at ? `만료 시각: ${formatDateTime(share.expires_at)}` : '무기한 공유'}
                            >
                              {formatShareExpiry(share.expires_at)}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="danger"
                            onClick={() => void handleRevokeShare(share)}
                            disabled={Boolean(revokingUserId)}
                            aria-label={`@${share.username} 공유 해제`}
                          >
                            {isRevoking ? '해제 중...' : '공유 해제'}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </>
            )}
          </div>
        )}
      </section>

      {/* 3. Proposals Review Section (UI for existing /notes/{id}/proposals API) */}
      <section id="note-proposals-section" tabIndex={-1} className="panel stack" aria-labelledby={`${propPanelId}-btn`}>
        <div className="row" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
          <button
            id={`${propPanelId}-btn`}
            type="button"
            aria-expanded={openProposals}
            aria-controls={propPanelId}
            onClick={() => setOpenProposals((v) => !v)}
            style={sectionHeaderStyle}
          >
            <span className="row" style={{ alignItems: 'center', gap: '0.4rem' }}>
              {openProposals ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
              <GitPullRequest size={16} aria-hidden="true" />
              <strong>수정 제안 검토</strong>
              <span className="muted" style={badgeStyle}>
                {proposals.length}건
              </span>
              {note.approval_required && (
                <span
                  className="row muted"
                  style={{ ...badgeStyle, alignItems: 'center', gap: '0.25rem' }}
                >
                  <ShieldCheck size={12} aria-hidden="true" />
                  <span>승인 필요</span>
                </span>
              )}
              {reviewableCount > 0 && (
                <span className="selected" style={{ ...badgeStyle, borderColor: 'transparent' }}>
                  검토 대기 {reviewableCount}
                </span>
              )}
            </span>
          </button>
          {openProposals && !note.trashed && (
            <button
              type="button"
              onClick={() => void loadProposals()}
              disabled={proposalsLoading}
              aria-label="수정 제안 새로고침"
              title="새로고침"
            >
              <RefreshCw size={14} aria-hidden="true" />
            </button>
          )}
        </div>

        {openProposals && (
          <div id={propPanelId} className="stack">
            {note.trashed ? (
              <p className="muted" role="status" style={{ fontSize: '0.85rem', margin: 0 }}>
                휴지통에 있는 노트의 수정 제안은 검토할 수 없습니다.
              </p>
            ) : (
              <>
                {proposalsError && (
                  <div
                    role="alert"
                    className="row"
                    style={{ alignItems: 'center', gap: '0.4rem', color: 'var(--syna-danger)', fontSize: '0.85rem' }}
                  >
                    <AlertCircle size={15} aria-hidden="true" />
                    <span>{proposalsError}</span>
                  </div>
                )}

                {proposalsNotice && (
                  <p role="status" className="muted" style={{ fontSize: '0.85rem', margin: 0 }}>
                    {proposalsNotice}
                  </p>
                )}

                {proposalsLoading && proposals.length === 0 ? (
                  <SkeletonList rows={2} label="수정 제안을 불러오는 중…" />
                ) : proposals.length === 0 ? (
                  <p className="muted" style={{ fontSize: '0.85rem', margin: 0 }}>
                    대기 중인 수정 제안이 없습니다.
                  </p>
                ) : (
                  <ul
                    className="stack scroll"
                    style={{
                      listStyle: 'none',
                      padding: 0,
                      margin: 0,
                      maxHeight: '360px',
                      gap: '0.6rem',
                    }}
                  >
                    {proposals.map((proposal) => {
                      const canDecide = note.can_edit && !proposal.mine && !note.trashed;
                      const isDeciding = decidingId === proposal.id;
                      const viewMode = viewModeByProposal[proposal.id] ?? 'diff';
                      const diff = viewMode === 'diff' ? buildLineDiff(note.body, proposal.body) : null;

                      return (
                        <li
                          key={proposal.id}
                          className="stack"
                          style={{
                            gap: '0.45rem',
                            padding: '0.6rem',
                            border: '1px solid var(--syna-border)',
                            borderRadius: '6px',
                          }}
                        >
                          <div
                            className="row"
                            style={{ alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}
                          >
                            <div className="row" style={{ alignItems: 'center', gap: '0.4rem' }}>
                              <strong>{proposal.title || '(제목 없음)'}</strong>
                              <span className="muted" style={badgeStyle}>
                                기준 v{proposal.version}
                              </span>
                              {proposal.mine && (
                                <span className="muted" style={badgeStyle}>
                                  내 제안
                                </span>
                              )}
                            </div>

                            <div className="row" style={{ gap: '0.25rem' }}>
                              <button
                                type="button"
                                className={viewMode === 'diff' ? 'selected' : undefined}
                                onClick={() =>
                                  setViewModeByProposal((prev) => ({ ...prev, [proposal.id]: 'diff' }))
                                }
                                style={{ padding: '0.15rem 0.45rem', fontSize: '0.78rem' }}
                              >
                                변경 비교
                              </button>
                              <button
                                type="button"
                                className={viewMode === 'full' ? 'selected' : undefined}
                                onClick={() =>
                                  setViewModeByProposal((prev) => ({ ...prev, [proposal.id]: 'full' }))
                                }
                                style={{ padding: '0.15rem 0.45rem', fontSize: '0.78rem' }}
                              >
                                제안 본문
                              </button>
                            </div>
                          </div>

                          {viewMode === 'diff' && diff ? (
                            <div
                              className="scroll"
                              aria-label="본문 변경 비교"
                              style={{
                                maxHeight: '180px',
                                fontFamily: 'monospace',
                                fontSize: '0.8rem',
                                lineHeight: 1.45,
                                border: '1px solid var(--syna-border)',
                                borderRadius: '4px',
                                padding: '0.4rem',
                                whiteSpace: 'pre-wrap',
                                wordBreak: 'break-word',
                              }}
                            >
                              {diff.lines.length === 0 ? (
                                <span className="muted">본문 변경 사항이 없습니다.</span>
                              ) : (
                                diff.lines.map((line, idx) => (
                                  <div
                                    key={`${proposal.id}-diff-${idx}`}
                                    style={{
                                      padding: '0 0.25rem',
                                      backgroundColor:
                                        line.kind === 'add'
                                          ? 'var(--syna-diff-add-bg)'
                                          : line.kind === 'del'
                                            ? 'var(--syna-diff-del-bg)'
                                            : 'transparent',
                                    }}
                                  >
                                    <span style={{ userSelect: 'none', marginRight: '0.4rem', opacity: 0.7 }}>
                                      {line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '}
                                    </span>
                                    <span>{line.text}</span>
                                  </div>
                                ))
                              )}
                              {diff.truncated && (
                                <div className="muted" style={{ marginTop: '0.35rem' }}>
                                  문서가 길어 일부만 비교했습니다. 전체 내용은 &ldquo;제안 본문&rdquo;에서 확인하세요.
                                </div>
                              )}
                            </div>
                          ) : (
                            <pre
                              className="scroll"
                              style={{
                                margin: 0,
                                maxHeight: '180px',
                                fontSize: '0.82rem',
                                whiteSpace: 'pre-wrap',
                                wordBreak: 'break-word',
                                border: '1px solid var(--syna-border)',
                                borderRadius: '4px',
                                padding: '0.45rem',
                              }}
                            >
                              {proposal.body || '(빈 본문)'}
                            </pre>
                          )}

                          <div
                            className="row"
                            style={{ alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}
                          >
                            {canDecide ? (
                              <div className="row" style={{ gap: '0.4rem' }}>
                                <button
                                  type="button"
                                  className="primary"
                                  onClick={() => void handleDecideProposal(proposal, true)}
                                  disabled={Boolean(decidingId)}
                                  style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}
                                >
                                  <Check size={14} aria-hidden="true" />
                                  <span>{isDeciding ? '처리 중...' : '승인'}</span>
                                </button>
                                <button
                                  type="button"
                                  className="danger"
                                  onClick={() => void handleDecideProposal(proposal, false)}
                                  disabled={Boolean(decidingId)}
                                  style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}
                                >
                                  <X size={14} aria-hidden="true" />
                                  <span>반려</span>
                                </button>
                              </div>
                            ) : (
                              <span className="muted" style={{ fontSize: '0.8rem' }}>
                                {proposal.mine
                                  ? '본인이 작성한 제안은 직접 승인하거나 반려할 수 없습니다.'
                                  : '편집 권한이 있는 사용자만 수정 제안을 승인·반려할 수 있습니다.'}
                              </span>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </>
            )}
          </div>
        )}
      </section>
    </aside>
  );
}
