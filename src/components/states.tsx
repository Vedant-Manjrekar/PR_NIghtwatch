import type { ReactNode } from "react";

export function EmptyState({
  title,
  hint,
}: {
  title: string;
  hint?: string;
}) {
  return (
    <div className="empty-state">
      <div className="empty-title">{title}</div>
      {hint ? <div className="empty-hint">{hint}</div> : null}
    </div>
  );
}

export function ErrorNote({
  title = "Something went wrong",
  children,
}: {
  title?: string;
  children: ReactNode;
}) {
  return (
    <div className="error-note">
      <div className="error-title">{title}</div>
      <div>{children}</div>
    </div>
  );
}

export function Notice({
  tone = "neutral",
  children,
}: {
  tone?: "neutral" | "warning";
  children: ReactNode;
}) {
  return <div className={`notice${tone === "warning" ? " warning" : ""}`}>{children}</div>;
}

export function PageSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div className="stack" aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }).map((_, index) => (
        <div
          key={index}
          className="skeleton"
          style={{ height: index === 0 ? 64 : 44, opacity: 1 - index * 0.12 }}
        />
      ))}
    </div>
  );
}