import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig } from "../src/config/env";
import { getDb } from "../src/db/client";
import { reconcileOrchestrationRuns } from "../src/lib/recovery/reconciliation";
import { createRemoteHeadReader } from "../src/lib/recovery/remote-head";

type CliArgs = {
  mode: "dry-run" | "write";
  storePath?: string;
  dbPath?: string;
  noRemoteRead: boolean;
  help: boolean;
};

function parseCliArgs(argv: string[]): CliArgs {
  const parsed: CliArgs = {
    mode: "dry-run",
    noRemoteRead: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      parsed.mode = "dry-run";
    } else if (arg === "--write") {
      parsed.mode = "write";
    } else if (arg === "--no-remote-read") {
      parsed.noRemoteRead = true;
    } else if ((arg === "--run-store" || arg === "--store") && argv[i + 1]) {
      parsed.storePath = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg === "--db" && argv[i + 1]) {
      parsed.dbPath = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      parsed.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return parsed;
}

const HELP = `Usage: npm run omega:reconcile -- [options]

Read-only by default. Writes only explicit lifecycle/intent metadata with --write.
Never resumes a workflow, changes an approval, pushes, merges, or retries a push.

Options:
  --dry-run                 Report intended changes without writing (default)
  --write                   Explicitly enable metadata writes
  --run-store <path>        Override OMEGA_RUN_STORE_PATH
  --db <path>               Override DATABASE_PATH
  --no-remote-read          Do not inspect remote heads for pending push intents
  --help, -h                Show this help
`;

const isDirectExecution =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

async function main(argv: string[]): Promise<void> {
  const cli = parseCliArgs(argv);
  if (cli.help) {
    console.log(HELP);
    return;
  }

  const config = loadConfig();
  const db = getDb(cli.dbPath ?? config.databasePath);
  const report = await reconcileOrchestrationRuns({
    db,
    mode: cli.mode,
    config,
    storePath: cli.storePath ?? config.omegaRunStorePath,
    remoteHeadReader: cli.noRemoteRead ? undefined : createRemoteHeadReader(config),
  });

  console.log(JSON.stringify(report, null, 2));
  if (report.errors.length > 0) {
    process.exitCode = 1;
  }
}

if (isDirectExecution) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(
      `[reconcile] ${error instanceof Error ? error.message : String(error)}`
    );
    process.exitCode = 1;
  });
}
