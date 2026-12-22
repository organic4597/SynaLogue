import type { CSSProperties } from "react";

export type SkeletonVariant = "line" | "pill" | "avatar" | "rect";

export interface SkeletonProps {
  variant?: SkeletonVariant;
  width?: string | number;
  height?: string | number;
  className?: string;
  style?: CSSProperties;
}

export function Skeleton({
  variant = "line",
  width,
  height,
  className = "",
  style,
}: SkeletonProps) {
  return (
    <span
      className={`syna-skeleton syna-skeleton-${variant}${className ? ` ${className}` : ""}`}
      style={{ width, height, ...style }}
      aria-hidden="true"
    />
  );
}

export function SkeletonText({ lines = 3 }: { lines?: number }) {
  return (
    <span className="syna-skeleton-text" aria-hidden="true">
      {Array.from({ length: lines }, (_, index) => (
        <Skeleton key={index} width={index === lines - 1 ? "62%" : "100%"} />
      ))}
    </span>
  );
}

const ROW_WIDTHS = [
  ["32%", "82%", "56%"],
  ["24%", "68%", ""],
  ["38%", "88%", "48%"],
  ["28%", "74%", ""],
];

export function SkeletonList({
  rows = 4,
  avatar = true,
  label = "목록을 불러오는 중…",
  decorative = false,
}: {
  rows?: number;
  avatar?: boolean;
  label?: string;
  decorative?: boolean;
}) {
  const content = Array.from({ length: rows }, (_, index) => {
    const [title, body, extra] = ROW_WIDTHS[index % ROW_WIDTHS.length];
    return (
      <div className="syna-skeleton-row" key={index} aria-hidden="true">
        {avatar && <Skeleton variant="avatar" />}
        <div className="syna-skeleton-row-body">
          <Skeleton width={title} height={12} />
          <Skeleton width={body} height={14} />
          {extra && <Skeleton width={extra} height={14} />}
        </div>
      </div>
    );
  });

  if (decorative) {
    return <div className="syna-skeleton-list">{content}</div>;
  }

  return (
    <div className="syna-skeleton-list" role="status" aria-live="polite" aria-busy="true" aria-label={label}>
      <span className="sr-only">{label}</span>
      {content}
    </div>
  );
}

export function SkeletonPanel({ label = "내용을 불러오는 중…" }: { label?: string }) {
  return (
    <div className="syna-skeleton-panel" role="status" aria-live="polite" aria-busy="true" aria-label={label}>
      <span className="sr-only">{label}</span>
      <div aria-hidden="true" className="syna-skeleton-panel-head">
        <Skeleton width="34%" height={18} />
        <Skeleton variant="pill" width={88} />
      </div>
      <div aria-hidden="true" className="syna-skeleton-panel-body">
        <SkeletonText lines={4} />
      </div>
    </div>
  );
}

export function SkeletonPage({ label = "화면을 불러오는 중…" }: { label?: string }) {
  return (
    <div className="syna-skeleton-page" role="status" aria-live="polite" aria-busy="true" aria-label={label}>
      <span className="sr-only">{label}</span>
      <div className="syna-skeleton-page-head" aria-hidden="true">
        <Skeleton width="min(320px, 55%)" height={26} />
        <Skeleton width="min(520px, 80%)" height={14} />
      </div>
      <div className="syna-skeleton-page-tools" aria-hidden="true">
        <Skeleton variant="pill" width={96} />
        <Skeleton variant="pill" width={72} />
        <Skeleton variant="pill" width={84} />
      </div>
      <div className="syna-skeleton-panel">
        <SkeletonList rows={5} label={label} decorative />
      </div>
    </div>
  );
}