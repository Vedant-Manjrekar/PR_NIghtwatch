import { loadConfig } from "@/config/env";
import { StatusBadge } from "@/components/status-badge";
import { ErrorNote, Notice } from "@/components/states";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Settings",
};

/**
 * Read-only view of the active, non-sensitive configuration. Tokens, API
 * keys, and secrets are deliberately never rendered here.
 */
export default function SettingsPage() {
  let config = null;
  let error: string | null = null;
  try {
    config = loadConfig();
  } catch (loadError) {
    error = loadError instanceof Error ? loadError.message : String(loadError);
  }

  if (error || !config) {
    return <ErrorNote title="Could not load configuration">{error ?? "Unknown error"}</ErrorNote>;
  }

  return (
    <div>
      <div className="page-header">
        <h1>Settings</h1>
        <div className="page-subtitle">
          Active server configuration (read-only). Secrets are configured through
          environment variables and are never displayed in the dashboard.
        </div>
      </div>

      <div className="section" style={{ marginTop: 0 }}>
        <Notice tone="warning">
          Autonomous push is{" "}
          <strong>{config.allowAutonomousPush ? "ENABLED" : "disabled"}</strong>. The
          dashboard and runner must never bypass the human approval gate; keep{" "}
          <span className="mono">ALLOW_AUTONOMOUS_PUSH=false</span>.
        </Notice>
      </div>

      <div className="two-col section" style={{ marginTop: 14 }}>
        <div className="card">
          <div className="kv-key" style={{ marginBottom: 8 }}>
            GitHub
          </div>
          <div className="kv-grid" style={{ gridTemplateColumns: "1fr" }}>
            <div className="kv-item">
              <div className="kv-key">Repository</div>
              <div className="kv-value mono">
                {config.githubOwner}/{config.githubRepo}
              </div>
            </div>
            <div className="kv-item">
              <div className="kv-key">API base URL</div>
              <div className="kv-value mono small">{config.githubApiBaseUrl}</div>
            </div>
            <div className="kv-item">
              <div className="kv-key">Token configured</div>
              <div className="kv-value">
                <StatusBadge
                  status={config.githubToken ? "passed" : "pending"}
                  label={config.githubToken ? "yes (value hidden)" : "no"}
                />
              </div>
            </div>
            <div className="kv-item">
              <div className="kv-key">Request timeout</div>
              <div className="kv-value">{config.githubRequestTimeoutMs} ms</div>
            </div>
          </div>
        </div>

        <div className="card">
          <div className="kv-key" style={{ marginBottom: 8 }}>
            Storage
          </div>
          <div className="kv-grid" style={{ gridTemplateColumns: "1fr" }}>
            <div className="kv-item">
              <div className="kv-key">Database path</div>
              <div className="kv-value mono small">{config.databasePath}</div>
            </div>
            <div className="kv-item">
              <div className="kv-key">Workspaces dir</div>
              <div className="kv-value mono small">{config.workspacesDir}</div>
            </div>
            <div className="kv-item">
              <div className="kv-key">Omega run store</div>
              <div className="kv-value mono small">{config.omegaRunStorePath}</div>
            </div>
          </div>
        </div>

        <div className="card">
          <div className="kv-key" style={{ marginBottom: 8 }}>
            Supervised runner
          </div>
          <div className="kv-grid" style={{ gridTemplateColumns: "1fr" }}>
            <div className="kv-item">
              <div className="kv-key">Poll interval</div>
              <div className="kv-value">{config.runnerPollIntervalMs} ms</div>
            </div>
            <div className="kv-item">
              <div className="kv-key">Worker concurrency</div>
              <div className="kv-value">{config.runnerWorkerConcurrency}</div>
            </div>
            <div className="kv-item">
              <div className="kv-key">Job attempt cap</div>
              <div className="kv-value">{config.runnerJobAttemptCap}</div>
            </div>
            <div className="kv-item">
              <div className="kv-key">Job budget</div>
              <div className="kv-value">{config.runnerJobBudgetMs / 60000} min</div>
            </div>
            <div className="kv-item">
              <div className="kv-key">Circuit cooldown</div>
              <div className="kv-value">{config.runnerCircuitCooldownMs / 60000} min</div>
            </div>
            <div className="kv-item">
              <div className="kv-key">Health endpoint</div>
              <div className="kv-value mono small">
                http://{config.runnerHealthHost}:{config.runnerHealthPort}/health
              </div>
            </div>
            <div className="kv-item">
              <div className="kv-key">Allow autonomous push</div>
              <div className="kv-value">
                <StatusBadge
                  status={config.allowAutonomousPush ? "failed" : "passed"}
                  label={String(config.allowAutonomousPush)}
                />
              </div>
            </div>
          </div>
        </div>

        <div className="card">
          <div className="kv-key" style={{ marginBottom: 8 }}>
            Recovery & reconciliation
          </div>
          <div className="kv-grid" style={{ gridTemplateColumns: "1fr" }}>
            <div className="kv-item">
              <div className="kv-key">Reconcile on startup</div>
              <div className="kv-value">{String(config.reconcileOnStartup)}</div>
            </div>
            <div className="kv-item">
              <div className="kv-key">Missing run policy</div>
              <div className="kv-value mono">{config.reconciliationMissingRunPolicy}</div>
            </div>
            <div className="kv-item">
              <div className="kv-key">Heartbeat / lease</div>
              <div className="kv-value">
                {config.recoveryHeartbeatMs} ms / {config.recoveryLeaseMs} ms
              </div>
            </div>
          </div>
          <div className="faint small" style={{ marginTop: 10 }}>
            Change configuration through environment variables (see .env.example),
            then restart the server.
          </div>
        </div>
      </div>
    </div>
  );
}