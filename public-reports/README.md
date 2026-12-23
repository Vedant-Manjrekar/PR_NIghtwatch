# PR Nightwatch — Public Nightly Reports

Standalone, read-only Next.js viewer for **PR Nightwatch Nightly Reports**, designed to build and deploy independently to Vercel without SQLite, the background runner, Omega workflows, or any environment secrets.

## Architecture

- **No database or backend dependency**: Reads static sanitized JSON files from `public/data/`:
  - `public/data/latest.json` — full latest nightly report (or `null` when empty)
  - `public/data/index.json` — index of all exported historical reports and summary metrics
  - `public/data/reports/<id>.json` — full detail for each historical report
- **Sanitized at export time**: The exporter reads SQLite read-only, scrubs token patterns (`ghp_*`, `github_pat_*`, `sqp_*`, `sk-*`, `Bearer ...`, credentialed URLs) and local filesystem paths from error strings, and never reads `.env*` or raw runner logs.
- **SonarQube Quality Gate data**: Scoped to each report's `[periodStart, periodEnd)` window from persisted `ci_checks` records.

## Generating & Updating Public Report Data

From the **repository root**:

```bash
npm run reports:export
```

Optional flags:

```bash
npx tsx scripts/export-public-reports.ts --db data/pr_nightwatch.db --out public-reports/public/data --limit 90
```

- `--db`: Path to the SQLite database (defaults to `DATABASE_PATH` env var or `data/pr_nightwatch.db`).
- `--out`: Output directory for sanitized JSON (defaults to `public-reports/public/data`).
- `--limit`: Maximum number of historical reports to export (default `90`, max `366`).

After running `npm run reports:export`, commit the updated files in `public-reports/public/data/` (or redeploy via Vercel CLI) to publish the latest reports.

## Local Development

```bash
cd public-reports
npm install
npm run dev
```

Open `http://localhost:3001`.

## Independent Vercel Deployment

### Option A: Vercel Dashboard (Git Integration)

1. Import this repository in Vercel.
2. Set **Root Directory** to `public-reports`.
3. Keep Framework Preset as **Next.js** (Install: `npm install`, Build: `npm run build`).
4. No environment variables or database bindings are required.
5. Deploy.

### Option B: Vercel CLI

```bash
cd public-reports
npx vercel --prod
```

## Limitations

- **Snapshot-based**: Reports reflect the state at the last `npm run reports:export` run; live runner health (`runnerAvailability`) is in-memory only and intentionally omitted.
- **Read-only**: Human approval actions, manual report generation, and workflow retries remain exclusively in the private local dashboard.
