"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";
import { ReportView } from "@/components/ReportView";
import { EmptyState, ErrorState, LoadingState } from "@/components/States";
import type { SanitizedNightlyReport } from "@/types/report";

interface DetailState {
  loading: boolean;
  notFound: boolean;
  error: string | null;
  report: SanitizedNightlyReport | null;
}

export default function PublicReportDetailPage() {
  const params = useParams<{ reportId: string }>();
  const reportId = params?.reportId ?? "";

  const [state, setState] = useState<DetailState>({
    loading: true,
    notFound: false,
    error: null,
    report: null,
  });

  useEffect(() => {
    let active = true;
    async function load() {
      if (!/^\d+$/.test(reportId)) {
        setState({
          loading: false,
          notFound: true,
          error: null,
          report: null,
        });
        return;
      }

      try {
        const res = await fetch(`/data/reports/${reportId}.json`, {
          cache: "no-store",
        });
        if (res.status === 404) {
          if (!active) return;
          setState({
            loading: false,
            notFound: true,
            error: null,
            report: null,
          });
          return;
        }
        if (!res.ok) {
          throw new Error(`Failed to load report #${reportId} (HTTP ${res.status})`);
        }
        const report = (await res.json()) as SanitizedNightlyReport;
        if (!active) return;
        setState({
          loading: false,
          notFound: false,
          error: null,
          report,
        });
      } catch (err) {
        if (!active) return;
        setState({
          loading: false,
          notFound: false,
          error: err instanceof Error ? err.message : String(err),
          report: null,
        });
      }
    }

    load();
    return () => {
      active = false;
    };
  }, [reportId]);

  return (
    <div>
      <div className="page-header">
        <div style={{ marginBottom: 8 }}>
          <Link href="/" className="link small">
            ← Back to Nightly Reports
          </Link>
        </div>
        <h1>Nightly Report #{reportId}</h1>
      </div>

      {state.loading ? (
        <LoadingState label={`Loading report #${reportId}...`} />
      ) : state.notFound ? (
        <EmptyState
          title={`Report #${reportId} not found`}
          hint="This report ID is not in the exported public dataset."
        />
      ) : state.error ? (
        <ErrorState
          title={`Could not load report #${reportId}`}
          message={state.error}
        />
      ) : state.report ? (
        <ReportView report={state.report} />
      ) : null}
    </div>
  );
}
