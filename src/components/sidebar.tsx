"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import {
  IconAgents,
  IconApprovals,
  IconLogs,
  IconMenu,
  IconMoon,
  IconOverview,
  IconPullRequest,
  IconReliability,
  IconSettings,
  IconWorkflow,
} from "./icons";

interface SidebarProps {
  pendingApprovals: number;
}

type ProbeState = "checking" | "ok" | "error";

interface RunnerStatus {
  label: string;
  tone: "ok" | "warn" | "error" | "unknown";
}

const NAV_ITEMS = [
  { href: "/", label: "Overview", icon: IconOverview, exact: true },
  { href: "/pull-requests", label: "Pull Requests", icon: IconPullRequest },
  { href: "/workflows", label: "Workflows", icon: IconWorkflow },
  { href: "/agents", label: "Agents", icon: IconAgents },
  { href: "/approvals", label: "Approvals", icon: IconApprovals, badge: true },
  { href: "/reliability", label: "Reliability", icon: IconReliability },
  { href: "/reports", label: "Nightly Reports", icon: IconMoon },
  { href: "/logs", label: "Activity Logs", icon: IconLogs },
  { href: "/settings", label: "Settings", icon: IconSettings },
];

export function Sidebar({ pendingApprovals }: SidebarProps) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [backend, setBackend] = useState<ProbeState>("checking");
  const [runner, setRunner] = useState<ProbeState>("checking");
  const [runnerStatus, setRunnerStatus] = useState<RunnerStatus>({
    label: "Runner: checking",
    tone: "unknown",
  });

  const probeBackend = useCallback(async () => {
    try {
      const response = await fetch("/api/health", { cache: "no-store" });
      const data = await response.json();
      setBackend(data?.status === "ok" ? "ok" : "error");
    } catch {
      setBackend("error");
    }
  }, []);

  const probeRunner = useCallback(async () => {
    try {
      const response = await fetch("/api/runner/health", { cache: "no-store" });
      const data = await response.json();
      if (data?.available && data.snapshot) {
        const status = String(data.snapshot.status ?? "unknown");
        setRunner("ok");
        setRunnerStatus({
          label: `Runner: ${status}`,
          tone: status === "running" ? "ok" : status === "error" ? "error" : "warn",
        });
      } else {
        setRunner("error");
        setRunnerStatus({ label: "Runner: not running", tone: "warn" });
      }
    } catch {
      setRunner("error");
      setRunnerStatus({ label: "Runner: unreachable", tone: "error" });
    }
  }, []);

  useEffect(() => {
    void probeBackend();
    void probeRunner();
    const runnerTimer = setInterval(() => void probeRunner(), 30_000);
    const backendTimer = setInterval(() => void probeBackend(), 60_000);
    return () => {
      clearInterval(runnerTimer);
      clearInterval(backendTimer);
    };
  }, [probeBackend, probeRunner]);

  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  const isActive = (item: (typeof NAV_ITEMS)[number]) =>
    item.exact ? pathname === item.href : pathname.startsWith(item.href);

  return (
    <>
      <div className="mobile-topbar">
        <button
          type="button"
          className="menu-button"
          aria-label="Toggle navigation"
          onClick={() => setOpen((value) => !value)}
        >
          <IconMenu />
        </button>
        <span style={{ fontWeight: 600, fontSize: "13.5px" }}>PR Nightwatch</span>
      </div>
      {open ? (
        <div className="sidebar-scrim" onClick={() => setOpen(false)} aria-hidden />
      ) : null}
      <aside className={`sidebar${open ? " open" : ""}${collapsed ? " collapsed" : ""}`}>
        <div className="sidebar-brand">
          <div className="sidebar-brand-mark">
            <IconMoon width={14} height={14} />
          </div>
          <div>
            <div className="sidebar-brand-name">PR Nightwatch</div>
            <div className="sidebar-brand-sub">Autonomous PR repair</div>
          </div>
        </div>
        <nav className="sidebar-nav">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const showBadge = item.badge && pendingApprovals > 0;
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`sidebar-link${isActive(item) ? " active" : ""}`}
              >
                <Icon />
                {!collapsed && <span>{item.label}</span>}
                {showBadge && !collapsed ? (
                  <span className="nav-badge">{pendingApprovals}</span>
                ) : null}
              </Link>
            );
          })}
        </nav>
        {!collapsed && (
          <div className="sidebar-status">
            <div className="status-row">
              <span
                className={`status-dot ${
                  backend === "ok" ? "ok" : backend === "error" ? "error" : "unknown"
                }`}
              />
              Backend API {backend === "checking" ? "…" : backend === "ok" ? "connected" : "unreachable"}
            </div>
            <div className="status-row">
              <span
                className={`status-dot ${
                  runner === "checking"
                    ? "unknown"
                    : runnerStatus.tone === "ok"
                      ? "ok"
                      : runnerStatus.tone === "warn"
                        ? "warn"
                        : "error"
                }`}
              />
              {runnerStatus.label}
            </div>
          </div>
        )}
      </aside>
    </>
  );
}