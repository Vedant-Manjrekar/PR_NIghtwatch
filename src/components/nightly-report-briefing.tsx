import Link from "next/link";
import type { ReactNode } from "react";
import type { NightlyReportRecord } from "@/db/repositories/nightly-reports";
import { buildReportBriefing } from "@/lib/reports/presentation";

/**
 * Human-readable morning briefing for one persisted nightly report.
 * All numbers and items come from buildReportBriefing (persisted records only).
 */
export function NightlyReportBriefing({
  report,
  technicalExtra,
}: {
  report: NightlyReportRecord;
  technicalExtra?: ReactNode;
}) {
  const briefing = buildReportBriefing(report);
  const { technical } = briefing;

  return (
    <>
      <div className="nightly-latest-label">
        <span>Latest report</span>
        <span className="nightly-latest-date">{briefing.reportDateLabel}</span>
        <span className="mono faint small">{report.reportDate}</span>
      </div>

      <div className="nightly-summary-grid">
        {briefing.cards.map((card) => {
          const tone = card.value && card.value > 0 ? card.tone : null;
          return (
            <div
              key={card.key}
              className={`nightly-summary-card${tone ? ` ${tone}` : ""}`}
            >
              <div className="nightly-summary-value">{card.value ?? "—"}</div>
              <div className="nightly-summary-label">{card.label}</div>
              <div className="nightly-summary-desc">{card.description}</div>
            </div>
          );
        })}
      </div>

      <section className="nightly-section">
        <div className="nightly-section-head">
          <h2>Needs your attention</h2>
          {briefing.attention.length > 0 ? (
            <span className="nightly-count-pill">
              {briefing.attention.length}
            </span>
          ) : null}
        </div>
        {briefing.attention.length === 0 ? (
          <div className="nightly-positive">
            <strong>Nothing needs your attention.</strong>
            <span>
              Everything PR Nightwatch worked on overnight is either complete or
              accounted for.
            </span>
          </div>
        ) : (
          <div className="nightly-attention-list">
            {briefing.attention.map((item) => (
              <article
                key={item.id}
                className={`nightly-attention-item ${item.tone}`}
              >
                <div className="nightly-attention-top">
                  <span className={`nightly-kind ${item.tone}`}>
                    {item.category}
                  </span>
                  <h3>{item.title}</h3>
                </div>
                <p className="nightly-attention-detail">{item.detail}</p>
                {item.links.length > 0 ? (
                  <div className="nightly-attention-links">
                    {item.links.map((link) => (
                      <Link
                        key={`${link.href}-${link.label}`}
                        href={link.href}
                        className="link-accent small"
                      >
                        {link.label} →
                      </Link>
                    ))}
                  </div>
                ) : null}
              </article>
            ))}
          </div>
        )}
      </section>

      <section className="nightly-section">
        <div className="nightly-section-head">
          <h2>Work completed</h2>
        </div>
        {briefing.workCompleted.length === 0 ? (
          <div className="nightly-muted-line">
            No activity metrics were recorded for this report.
          </div>
        ) : (
          <div className="nightly-completed-list">
            {briefing.workCompleted.map((metric) => (
              <div key={metric.key} className="nightly-completed-row">
                <div className="nightly-completed-value">{metric.value}</div>
                <div>
                  <div className="nightly-completed-label">{metric.label}</div>
                  <div className="nightly-completed-desc">
                    {metric.description}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <details className="collapse nightly-technical">
        <summary>Technical details</summary>
        <div className="nightly-technical-body">
          <div className="nightly-tech-grid">
            <div className="nightly-tech-item">
              <div className="nightly-tech-label">Reporting period (UTC)</div>
              <div className="mono">
                {technical.periodStart ?? "—"} → {technical.periodEnd ?? "—"}
              </div>
            </div>
            <div className="nightly-tech-item">
              <div className="nightly-tech-label">User-facing timezone</div>
              <div className="mono">{technical.timezone ?? "—"}</div>
            </div>
            <div className="nightly-tech-item">
              <div className="nightly-tech-label">Generated at (UTC)</div>
              <div className="mono">{technical.generatedAt ?? "—"}</div>
            </div>
            <div className="nightly-tech-item">
              <div className="nightly-tech-label">Report source</div>
              <div>{technical.generationSource ?? "—"}</div>
            </div>
            <div className="nightly-tech-item">
              <div className="nightly-tech-label">Approvals</div>
              <div className="mono">
                {technical.approvalsGranted} granted ·{" "}
                {technical.approvalsRejected} rejected
              </div>
            </div>
          </div>

          <div className="nightly-tech-block">
            <div className="nightly-tech-label">Reconciliation &amp; recovery</div>
            {technical.reconciliation.length === 0 ? (
              <div className="nightly-tech-value">
                No reconciliation events recorded for this period.
              </div>
            ) : (
              <ul className="nightly-tech-list mono">
                {technical.reconciliation.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            )}
          </div>

          <div className="nightly-tech-block">
            <div className="nightly-tech-label">
              Workflow IDs &amp; execution references
            </div>
            {technical.workflowReferences.length === 0 ? (
              <div className="nightly-tech-value">No workflow references recorded.</div>
            ) : (
              <div className="nightly-tech-refs">
                {technical.workflowReferences.map((ref) => (
                  <div key={ref.omegaRunId} className="nightly-tech-ref">
                    <Link
                      href={`/workflows/${encodeURIComponent(ref.omegaRunId)}`}
                      className="link-accent mono"
                    >
                      {ref.omegaRunId}
                    </Link>
                    <span className="nightly-tech-ref-context">
                      {ref.contexts.join(" · ")}
                      {ref.approvalRecordId !== null
                        ? ` · approval #${ref.approvalRecordId}`
                        : ""}
                      {ref.workspaceId ? ` · ${ref.workspaceId}` : ""}
                      {ref.commitSha ? ` · ${ref.commitSha}` : ""}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {technicalExtra}

          <div className="nightly-tech-footer faint small mono">
            Report #{technical.reportId}
            {technical.summaryVersion !== null
              ? ` · summary v${technical.summaryVersion}`
              : ""}
          </div>
        </div>
      </details>
    </>
  );
}
