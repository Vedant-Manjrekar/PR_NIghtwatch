"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "./button";

interface GenerateResponse {
  created?: boolean;
  createdDates?: string[];
  errors?: string[];
  report?: { reportDate: string };
}

/**
 * Manual nightly report trigger. Calls the same idempotent generation
 * endpoint the runner uses, so pressing it can never duplicate a report.
 */
export function GenerateReportButton() {
  const router = useRouter();
  const [state, setState] = useState<"idle" | "working" | "done" | "error">("idle");
  const [message, setMessage] = useState<string | null>(null);

  async function generate() {
    setState("working");
    setMessage(null);
    try {
      const response = await fetch("/api/nightly-reports/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const data = (await response.json().catch(() => null)) as GenerateResponse | null;
      if (!response.ok) {
        const detail =
          data && typeof data === "object" && "error" in data
            ? String((data as { error: unknown }).error)
            : `Request failed (${response.status})`;
        throw new Error(detail);
      }
      if (data?.createdDates) {
        setMessage(
          data.createdDates.length > 0
            ? `Generated: ${data.createdDates.join(", ")}`
            : "All reports in the lookback window already exist."
        );
      } else if (data?.report) {
        setMessage(
          data.created
            ? `Report generated for ${data.report.reportDate}.`
            : `Report for ${data.report.reportDate} already exists.`
        );
      }
      setState("done");
      router.refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
      setState("error");
    }
  }

  return (
    <div className="row" style={{ gap: 10, alignItems: "center", flexWrap: "wrap" }}>
      <Button variant="primary" loading={state === "working"} onClick={generate}>
        {state === "working" ? "Generating…" : "Generate latest report"}
      </Button>
      {message ? (
        <span
          className="small"
          style={state === "error" ? { color: "var(--danger)" } : undefined}
        >
          {message}
        </span>
      ) : null}
    </div>
  );
}