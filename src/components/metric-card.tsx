import Link from "next/link";

export function MetricCard({
  label,
  value,
  hint,
  tone,
  href,
}: {
  label: string;
  value: number | string;
  hint?: string;
  tone?: "danger" | "warning" | "success";
  href?: string;
}) {
  const body = (
    <>
      <div className="metric-label">{label}</div>
      <div className={`metric-value${tone ? ` ${tone}` : ""}`}>{value}</div>
      {hint ? <div className="metric-hint">{hint}</div> : null}
    </>
  );
  if (href) {
    return (
      <Link href={href} className="metric-card">
        {body}
      </Link>
    );
  }
  return <div className="metric-card">{body}</div>;
}