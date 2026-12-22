import { Skeleton } from '../../app/Skeleton';

export function TeamSkeleton({ serverName }: { serverName?: string }) {
  return (
    <div className="team-skeleton stack" role="status" aria-live="polite" aria-label="서버 데이터를 불러오는 중">
      <div className="team-skeleton-header stack">
        <div className="row team-skeleton-tabs" aria-hidden="true">
          <Skeleton variant="pill" className="sk-w-sm" />
          <Skeleton variant="pill" className="sk-w-md" />
          <Skeleton variant="pill" className="sk-w-sm" />
          <Skeleton variant="pill" className="sk-w-md" />
          <Skeleton variant="pill" className="sk-w-md" />
        </div>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <div className="row" style={{ gap: 10 }}>
            {serverName ? (
              <strong className="team-skeleton-name">{serverName}</strong>
            ) : (
              <Skeleton className="sk-w-title" height={18} />
            )}
            <Skeleton className="sk-w-crumb" height={14} />
          </div>
          <span className="team-skeleton-status muted">서버 데이터를 불러오는 중...</span>
        </div>
      </div>

      <div className="team-skeleton-tools row" aria-hidden="true">
        <Skeleton variant="pill" className="sk-w-md" />
        <Skeleton variant="pill" className="sk-w-sm" />
      </div>

      <div className="team-skeleton-stream stack" aria-hidden="true">
        {[
          { w1: '24%', w2: '78%', w3: '48%' },
          { w1: '18%', w2: '62%', w3: '' },
          { w1: '30%', w2: '86%', w3: '55%' },
          { w1: '22%', w2: '70%', w3: '' },
        ].map((row, idx) => (
          <div key={idx} className="team-skeleton-msg">
            <Skeleton variant="avatar" />
            <div className="stack" style={{ gap: 7, flex: 1, minWidth: 0 }}>
              <Skeleton width={row.w1} height={12} />
              <Skeleton width={row.w2} height={14} />
              {row.w3 && <Skeleton width={row.w3} height={14} />}
            </div>
          </div>
        ))}
      </div>

      <div className="team-skeleton-composer row" aria-hidden="true">
        <Skeleton width="42%" height={14} />
        <Skeleton variant="pill" className="sk-w-sm" style={{ marginInlineStart: 'auto' }} />
      </div>
    </div>
  );
}