/**
 * Timezone-aware calendar-day helpers for nightly reporting.
 *
 * Pure functions built on the standard library `Intl` API only — no external
 * dependencies. All persisted timestamps in this project are ISO-8601 UTC
 * strings ("...Z"), which sort lexicographically, so period boundaries are
 * computed here and stored as UTC ISO strings.
 */

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** System IANA timezone, used when no explicit timezone is configured. */
export function systemTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** Validates an IANA timezone identifier (throws on invalid values). */
export function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/** Resolves the configured reporting timezone, falling back to the system one. */
export function resolveReportTimezone(configured?: string | null): string {
  const candidate = configured?.trim();
  if (candidate && isValidTimezone(candidate)) {
    return candidate;
  }
  return systemTimezone();
}

export function isReportDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

/** Calendar date (YYYY-MM-DD) of an instant as observed in a timezone. */
export function dateInTimezone(epochMs: number, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(epochMs));
  const lookup: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== "literal") lookup[part.type] = part.value;
  }
  return `${lookup.year}-${lookup.month}-${lookup.day}`;
}

/** Adds whole calendar days to a YYYY-MM-DD date (calendar arithmetic, no DST effects). */
export function addCalendarDays(reportDate: string, days: number): string {
  const [year, month, day] = reportDate.split("-").map(Number);
  const shifted = new Date(Date.UTC(year, month - 1, day + days));
  return shifted.toISOString().slice(0, 10);
}

/**
 * UTC offset (ms, east of UTC positive) of an instant in a timezone.
 * Two-pass correction keeps DST transition days accurate.
 */
function timeZoneOffsetMs(epochMs: number, timezone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(epochMs));
  const lookup: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== "literal") lookup[part.type] = part.value;
  }
  const hour = lookup.hour === "24" ? "00" : lookup.hour;
  const asUtc = Date.UTC(
    Number(lookup.year),
    Number(lookup.month) - 1,
    Number(lookup.day),
    Number(hour),
    Number(lookup.minute),
    Number(lookup.second)
  );
  return asUtc - epochMs;
}

/** Local midnight of a calendar date in a timezone, as an epoch-ms instant. */
function localMidnightMs(reportDate: string, timezone: string): number {
  const [year, month, day] = reportDate.split("-").map(Number);
  const utcMidnight = Date.UTC(year, month - 1, day);
  let offset = timeZoneOffsetMs(utcMidnight, timezone);
  let candidate = utcMidnight - offset;
  // DST edge: the offset at the candidate instant may differ from the one at
  // the UTC-midnight probe; one correction pass resolves both transition days.
  const correctedOffset = timeZoneOffsetMs(candidate, timezone);
  if (correctedOffset !== offset) {
    candidate = utcMidnight - correctedOffset;
  }
  return candidate;
}

export interface ReportPeriod {
  /** Inclusive start, UTC ISO string. */
  periodStart: string;
  /** Exclusive end (= start of the next calendar day), UTC ISO string. */
  periodEnd: string;
}

/**
 * [00:00, next-day 00:00) of a calendar date in a timezone, expressed as UTC
 * ISO strings. DST-shortened/lengthened days produce correct 23h/25h spans.
 */
export function dayBoundsInTimezone(reportDate: string, timezone: string): ReportPeriod {
  if (!isReportDate(reportDate)) {
    throw new Error(`Invalid report date: ${reportDate}`);
  }
  const startMs = localMidnightMs(reportDate, timezone);
  const endMs = localMidnightMs(addCalendarDays(reportDate, 1), timezone);
  return {
    periodStart: new Date(startMs).toISOString(),
    periodEnd: new Date(endMs).toISOString(),
  };
}

/**
 * The most recent completed reporting day: yesterday as observed in the
 * timezone. A day becomes reportable only once the next day has begun.
 */
export function mostRecentCompletedReportDate(epochMs: number, timezone: string): string {
  return addCalendarDays(dateInTimezone(epochMs, timezone), -1);
}