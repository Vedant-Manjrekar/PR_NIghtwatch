import { loadConfig } from "@/config/env";
import { getDb } from "@/db/client";
import { NightlyReportsRepository } from "@/db/repositories/nightly-reports";
import { GenerateReportButton } from "@/components/generate-report-button";
import { NightlyReportBriefing } from "@/components/nightly-report-briefing";
import { NightlyReportHistory } from "@/components/nightly-report-history";
import { EmptyState, ErrorNote } from "@/components/states";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Nightly Reports",
};

export default function NightlyReportsPage() {
  let reports: ReturnType<NightlyReportsRepository["list"]> = [];
  let error: string | null = null;
  try {
    const config = loadConfig();
    reports = new NightlyReportsRepository(getDb(config.databasePath)).list({
      limit: 60,
    });
  } catch (loadError) {
    error = loadError instanceof Error ? loadError.message : String(loadError);
  }

  const latest = reports[0] ?? null;

  return (
    <div>
      <div className="page-header">
        <div className="spread" style={{ alignItems: "flex-start" }}>
          <div>
            <h1>Nightly Reports</h1>
            <div className="page-subtitle">
              Your morning summary of what PR Nightwatch monitored, fixed and what
              needs your attention.
            </div>
          </div>
          <GenerateReportButton />
        </div>
      </div>

      {error ? (
        <ErrorNote title="Could not load nightly reports">{error}</ErrorNote>
      ) : (
        <>
          {latest ? (
            <div className="nightly-briefing">
              <NightlyReportBriefing report={latest} />
            </div>
          ) : null}

          <div className="section">
            <div className="nightly-section-head">
              <h2>Report history</h2>
              {reports.length > 0 ? (
                <span className="nightly-count-pill">{reports.length}</span>
              ) : null}
            </div>
            {reports.length === 0 ? (
              <EmptyState
                title="No nightly reports yet"
                hint="Reports are generated automatically by the runner after each day completes, or use the generate button above."
              />
            ) : (
              <NightlyReportHistory reports={reports} />
            )}
          </div>
        </>
      )}
    </div>
  );
}
