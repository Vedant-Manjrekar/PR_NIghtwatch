import http from "node:http";
import type { AddressInfo } from "node:net";
import type { RunnerHealthSnapshot } from "@/lib/runner/types";

export interface RunnerHealthServerOptions {
  host: string;
  port: number;
  getSnapshot: () => RunnerHealthSnapshot;
  onError?: (error: unknown) => void;
}

/**
 * Minimal in-process HTTP health endpoint for the supervised runner.
 * GET /health      → full runner health snapshot (JSON)
 * GET /health/live → liveness probe
 */
export class RunnerHealthServer {
  private server: http.Server | null = null;
  private readonly options: RunnerHealthServerOptions;

  constructor(options: RunnerHealthServerOptions) {
    this.options = options;
  }

  async start(): Promise<number> {
    if (this.server) {
      return this.port();
    }
    const server = http.createServer((req, res) => {
      const url = (req.url ?? "/").split("?")[0];
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "METHOD_NOT_ALLOWED" } }));
        return;
      }
      if (url === "/health/live") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (url === "/health") {
        try {
          const snapshot = this.options.getSnapshot();
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(snapshot));
        } catch (error) {
          this.options.onError?.(error);
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: { code: "HEALTH_SNAPSHOT_FAILED", message: error instanceof Error ? error.message : String(error) },
            })
          );
        }
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "NOT_FOUND" } }));
    });
    server.on("error", (error) => this.options.onError?.(error));

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.options.port, this.options.host, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    this.server = server;
    return this.port();
  }

  port(): number {
    if (!this.server) {
      return this.options.port;
    }
    const address = this.server.address() as AddressInfo | null;
    return address?.port ?? this.options.port;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) {
      return;
    }
    this.server = null;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }
}