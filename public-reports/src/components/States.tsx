export function LoadingState({ label = "Loading report data..." }: { label?: string }) {
  return (
    <div className="state-box" aria-busy="true" aria-label={label}>
      <div className="skeleton-grid">
        <div className="skeleton-card" />
        <div className="skeleton-card" />
        <div className="skeleton-card" />
        <div className="skeleton-card" />
      </div>
      <div className="skeleton-bar" />
      <div className="skeleton-bar short" />
      <p className="muted small">{label}</p>
    </div>
  );
}

export function EmptyState({
  title,
  hint,
}: {
  title: string;
  hint?: string;
}) {
  return (
    <div className="empty-box">
      <div className="empty-title">{title}</div>
      {hint ? <div className="empty-hint">{hint}</div> : null}
    </div>
  );
}

export function ErrorState({
  title = "Unable to load report",
  message,
}: {
  title?: string;
  message: string;
}) {
  return (
    <div className="error-box" role="alert">
      <div className="error-title">{title}</div>
      <div className="error-msg">{message}</div>
    </div>
  );
}
