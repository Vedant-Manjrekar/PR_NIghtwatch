"use client";

import { useEffect, useState } from "react";
import { HistoryList } from "@/components/HistoryList";
import { ReportView } from "@/components/ReportView";
import { EmptyState, ErrorState, LoadingState } from "@/components/States";
import type { PublicReportsIndex, SanitizedNightlyReport } from "@/types/report";

interface LoadState {
  loading: boolean;
  error: string | null;
  latest: SanitizedNightlyReport | null;
  index: PublicReportsIndex | null;
}

export default function PublicReportsHomePage() {
  const [state, setState] = useState<LoadState>({
    loading: true,
    error: null,
    latest: null,
    index: null,
  });

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const [latestRes, indexRes] = await Promise.all([
          fetch("/data/latest.json", { cache: "no-store" }),
          fetch("/data/index.json", { cache: "no-store" }),
        ]);

        if (!latestRes.ok) {
          throw new Error(`Failed to load latest.json (HTTP ${latestRes.status})`);
        }
        if (!indexRes.ok) {
          throw new Error(`Failed to load index.json (HTTP ${indexRes.status})`);
        }

        const latestData = (await latestRes.json()) as SanitizedNightlyReport | null;
        const indexData = (await indexRes.json()) as PublicReportsIndex;

        if (!active) return;
        setState({
          loading: false,
          error: null,
          latest: latestData,
          index: indexData,
        });
      } catch (err) {
        if (!active) return;
        setState({
          loading: false,
          error: err instanceof Error ? err.message : String(err),
          latest: null,
          index: null,
        });
      }
    }

    load();
    return () => {
      active = false;
    };
  }, []);

  return (
    <div>
      <div className="page-header">
        <h1>Nightly Reports</h1>
        <p className="page-subtitle">
          Public read-only summary of PR Nightwatch monitoring, verification,
          quality gates, pushes, and recovery activity.
        </p>
      </div>

      {state.loading ? (
        <LoadingState />
      ) : state.error ? (
        <ErrorState
          title="Could not load nightly reports"
          message={state.error}
        />
      ) : !state.latest && (!state.index || state.index.reports.length === 0) ? (
        <EmptyState
          title="No nightly reports published yet"
          hint="Run the export script locally to generate sanitized JSON reports under public-reports/public/data/."
        />
      ) : (
        <>
          {state.latest ? <ReportView report={state.latest} isLatest /> : null}

          <section className="section">
            <div className="section-head">
              <h2 className="section-title">Historical reports</h2>
              {state.index && state.index.reports.length > 0 ? (
                <span className="pill neutral">
                  {state.index.reports.length} report
                  {state.index.reports.length === 1 ? "" : "s"}
                </span>
              ) : null}
            </div>
            {!state.index || state.index.reports.length === 0 ? (
              <EmptyState title="No historical reports available" />
            ) : (
              <HistoryList reports={state.index.reports} />
            )}
          </section>
        </>
      )}
    </div>
  );
}
