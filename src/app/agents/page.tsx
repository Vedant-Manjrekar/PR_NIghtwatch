"use client";

import { useEffect, useState } from "react";
import { formatRelative } from "@/lib/dashboard/format";
import { StatusBadge } from "@/components/status-badge";
import { EmptyState, ErrorNote } from "@/components/states";
import { IconExternal } from "@/components/icons";

interface AgentInfo {
  name: string;
  endpoint: string;
  description: string;
  stats: Array<{ label: string; value: string | number }>;
  lastRun?: string;
  status: "ok" | "warn" | "error" | "unknown";
}

const KNOWN_AGENTS = [
  {
    name: "PR Monitor",
    endpoint: "GET /api/agents/pr-monitor/run",
    description: "Syncs open pull requests and inspects CI status, checks, and workflow runs.",
  },
  {
    name: "Failure Investigator",
    endpoint: "POST /api/agents/failure-investigator/run",
    description: "Analyzes failing CI, logs, and diffs to produce root cause and actionable findings.",
  },
  {
    name: "Coding Worker",
    endpoint: "POST /api/agents/coding-worker/run",
    description: "Applies a minimal fix in an isolated workspace using the Tirion CLI.",
  },
  {
    name: "Verification",
    endpoint: "POST /api/agents/verification/run",
    description: "Runs dependency install, tests, lint, and fix validation inside the workspace.",
  },
  {
    name: "Quality Gate",
    endpoint: "POST /api/agents/quality-gate/run",
    description: "Evaluates the SonarQube/SonarCloud quality gate check for the current head SHA.",
  },
  {
    name: "GitHub Push",
    endpoint: "POST /api/agents/github-push/run",
    description: "Mandatory gate: workflows pause here until a human approves or rejects the push.",
  },
] as const;

export default function AgentsPage() {
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    async function load() {
      try {
        const infos = await Promise.all(
          KNOWN_AGENTS.map(async (agent) => {
            let stats: Array<{ label: string; value: string | number }> = [];
            let lastRun: string | undefined;
            let status: "ok" | "warn" | "error" | "unknown" = "unknown";

            try {
              const res = await fetch(agent.endpoint.replace("POST ", "").replace("GET ", ""), {
                method: agent.endpoint.startsWith("POST") ? "POST" : "GET",
                headers: { "Content-Type": "application/json" },
                body: agent.endpoint.startsWith("POST") ? JSON.stringify({}) : undefined,
              });
              if (res.ok) {
                const data = await res.json();
                stats = [
                  { label: "Last status", value: data.status ?? "unknown" },
                  { label: "Duration", value: data.durationMs ? `${Math.round(data.durationMs / 1000)}s` : "—" },
                ];
                lastRun = new Date().toISOString();
                status = data.status === "ok" ? "ok" : data.status === "error" ? "error" : "warn";
              }
            } catch {
              // Agent endpoint not reachable or not implemented
            }

            return {
              name: agent.name,
              endpoint: agent.endpoint,
              description: agent.description,
              stats,
              lastRun,
              status,
            };
          })
        );
        setAgents(infos);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(false);
      }
    }
    load();
  }, []);

  if (loading) {
    return (
      <div>
        <div className="page-header">
          <h1>Agents</h1>
          <div className="page-subtitle">Configured AI agents and their runtime statistics.</div>
        </div>
        <div style={{ padding: "48px 24px", textAlign: "center", color: "var(--text-muted)" }}>Loading…</div>
      </div>
    );
  }

  if (error) {
    return (
      <div>
        <div className="page-header">
          <h1>Agents</h1>
          <div className="page-subtitle">Configured AI agents and their runtime statistics.</div>
        </div>
        <ErrorNote title="Could not load agents">{error}</ErrorNote>
      </div>
    );
  }

  if (agents.length === 0) {
    return (
      <div>
        <div className="page-header">
          <h1>Agents</h1>
          <div className="page-subtitle">Configured AI agents and their runtime statistics.</div>
        </div>
        <EmptyState title="No agents configured" hint="Add agent configurations in settings." />
      </div>
    );
  }

  return (
    <div>
      <div className="page-header">
        <h1>Agents</h1>
        <div className="page-subtitle">Configured AI agents and their runtime statistics.</div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(320px, 1fr))", gap: "16px" }}>
        {agents.map((agent) => (
          <div key={agent.name} className="card">
            <div className="row" style={{ marginBottom: 3, justifyContent: "space-between" }}>
              <div className="cell-title" style={{ fontSize: "13.5px" }}>{agent.name}</div>
              <span className="mono faint small">{agent.endpoint}</span>
            </div>
            <div className="small muted" style={{ marginBottom: 8, minHeight: 32 }}>
              {agent.description}
            </div>
            {agent.stats.length > 0 && (
              <div>
                {agent.stats.map((stat) => (
                  <div className="spread small" key={stat.label} style={{ marginTop: 3 }}>
                    <span className="muted">{stat.label}</span>
                    <span className="mono">{stat.value}</span>
                  </div>
                ))}
              </div>
            )}
            {(agent.lastRun || agent.status !== "unknown") && (
              <div style={{ marginTop: 8, borderTop: "1px solid var(--border)", paddingTop: 6 }}>
                <div className="row small" style={{ alignItems: "center" }}>
                  <span className="faint" style={{ marginBottom: 1 }}>
                    {agent.lastRun ? `Last run: ${formatRelative(agent.lastRun)}` : "Never run"}
                  </span>
                  <StatusBadge status={agent.status} label={agent.status} dot />
                </div>
              </div>
            )}
          </div>
        ))}
      </div>

      <div style={{ marginTop: 14 }}>
        <p className="small muted">
          Agents run autonomously as part of the orchestration pipeline. Each agent exposes a health endpoint
          and statistics for observability.
        </p>
      </div>
    </div>
  );
}