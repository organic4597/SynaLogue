import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { KeyRound, RefreshCw, ShieldCheck } from 'lucide-react';
import { api, type Me } from '../../lib/api';
export const stepupApi = <T=unknown,>(path:string)=>api<T>(path);

type StepupStatus = {
  operator: boolean; required: boolean; verified: boolean; configured: boolean;
  expires_at: string | null; remaining_seconds: number; ttl_seconds: number;
  locked: boolean; retry_after_seconds: number; failed_count: number; max_attempts: number;
};

const errMsg = (e: unknown) => (e instanceof Error ? e.message : '요청을 처리하지 못했습니다.');

export default function Stepup({ me, children }: { me: Me; children: ReactNode }) {
  const [status, setStatus] = useState<StepupStatus | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setStatus(await api<StepupStatus>('/stepup/status'));
      setError(null);
    } catch (e) { setError(errMsg(e)); }
  }, []);

  useEffect(() => { if (me.operator) void load(); }, [me.operator, load]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      await api<StepupStatus>('/stepup/verify', 'POST', { code: code.trim() });
      setCode('');
    } catch (e) { setError(errMsg(e)); }
    finally { setBusy(false); await load(); }
  }

  async function revoke() {
    setBusy(true); setError(null);
    try {
      await api('/stepup/revoke', 'POST');
    } catch (e) { setError(errMsg(e)); }
    finally { setBusy(false); await load(); }
  }

  if (!me.operator) return <>{children}</>;

  if (!status) {
    return (
      <section className="panel stack" role="status" aria-live="polite">
        {error ?? '2단계 인증 상태를 확인하고 있습니다...'}
        {error && <button type="button" onClick={() => void load()}>다시 시도</button>}
      </section>
    );
  }

  if (status.verified) {
    return (
      <div className="stack">
        <div className="row panel">
          <ShieldCheck size={16} aria-hidden="true" />
          <span>운영자 2단계 인증됨 · 남은 시간 {Math.max(1, Math.ceil(status.remaining_seconds / 60))}분</span>
          <button type="button" onClick={() => void load()} disabled={busy} aria-label="인증 상태 새로고침">
            <RefreshCw size={14} aria-hidden="true" />
          </button>
          <button type="button" onClick={() => void revoke()} disabled={busy}>인증 해제</button>
        </div>
        {error && <p role="alert" className="danger">{error}</p>}
        {children}
      </div>
    );
  }

  const blocked = busy || !status.configured || status.locked;

  return (
    <section className="panel stack" aria-label="운영자 2단계 인증">
      <div className="row">
        <KeyRound size={18} aria-hidden="true" />
        <h2>운영자 2단계 인증</h2>
      </div>
      <p className="muted">
        운영 기능을 사용하려면 인증 앱의 6자리 코드를 입력하세요. 인증은 현재 세션에서만
        {' '}{Math.round(status.ttl_seconds / 60)}분간 유지됩니다.
      </p>
      {!status.configured && (
        <p role="alert" className="danger">이 계정에는 2단계 인증 시크릿이 구성되지 않았습니다. 운영자에게 문의하세요.</p>
      )}
      {status.locked && (
        <p role="alert" className="danger">
          시도 횟수를 초과했습니다. 약 {Math.max(1, Math.ceil(status.retry_after_seconds / 60))}분 후 다시 시도하세요.
        </p>
      )}
      {error && <p role="alert" className="danger">{error}</p>}
      <form className="stack" onSubmit={submit}>
        <label htmlFor="stepup-code">인증 코드</label>
        <input
          id="stepup-code"
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="[0-9]{6}"
          maxLength={6}
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
          disabled={blocked}
          required
        />
        <div className="row">
          <button type="submit" className="primary" disabled={blocked || code.trim().length !== 6}>
            {busy ? '확인 중...' : '인증'}
          </button>
          <button type="button" onClick={() => void load()} disabled={busy}>새로고침</button>
        </div>
      </form>
    </section>
  );
}
