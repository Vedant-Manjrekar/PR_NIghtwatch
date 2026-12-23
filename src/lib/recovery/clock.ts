export interface Clock {
  now(): string;
  nowMs(): number;
}

export const systemClock: Clock = {
  now: () => new Date().toISOString(),
  nowMs: () => Date.now(),
};

/** Deterministic clock for lease, heartbeat and reconciliation tests. */
export class FakeClock implements Clock {
  private currentMs: number;

  constructor(start: string | number = "2026-12-20T00:00:00.000Z") {
    this.currentMs = typeof start === "number" ? start : Date.parse(start);
    if (!Number.isFinite(this.currentMs)) {
      throw new Error(`Invalid FakeClock start: ${String(start)}`);
    }
  }

  nowMs(): number {
    return this.currentMs;
  }

  now(): string {
    return new Date(this.currentMs).toISOString();
  }

  advance(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new Error("FakeClock advance requires a non-negative finite duration");
    }
    this.currentMs += ms;
  }

  set(value: string | number): void {
    const next = typeof value === "number" ? value : Date.parse(value);
    if (!Number.isFinite(next)) {
      throw new Error(`Invalid FakeClock value: ${String(value)}`);
    }
    this.currentMs = next;
  }
}
