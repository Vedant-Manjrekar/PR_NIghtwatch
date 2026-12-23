import fs from "node:fs";
import path from "node:path";

export type RunnerLogLevel = "info" | "warn" | "error";

export interface LogRecord {
  ts: string;
  level: RunnerLogLevel;
  event: string;
  [field: string]: unknown;
}

export interface LogSink {
  appendLine(line: string): void;
}

/** In-memory sink used by tests; captures every emitted JSON line. */
export class MemoryLogSink implements LogSink {
  readonly lines: string[] = [];

  appendLine(line: string): void {
    this.lines.push(line);
  }

  records(): LogRecord[] {
    return this.lines.map((line) => JSON.parse(line) as LogRecord);
  }

  events(event: string): LogRecord[] {
    return this.records().filter((record) => record.event === event);
  }
}

export interface FileLogSinkOptions {
  filePath: string;
  maxBytes: number;
  maxFiles: number;
}

/**
 * Append-only JSON-lines sink with size-based rotation. When the active file
 * exceeds maxBytes it is shifted to `<file>.1` (older rotations are shifted
 * up and the oldest beyond maxFiles is dropped).
 */
export class FileLogSink implements LogSink {
  private readonly filePath: string;
  private readonly maxBytes: number;
  private readonly maxFiles: number;
  private currentSize = -1;

  constructor(options: FileLogSinkOptions) {
    this.filePath = options.filePath;
    this.maxBytes = options.maxBytes;
    this.maxFiles = options.maxFiles;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    this.currentSize = fs.existsSync(this.filePath)
      ? fs.statSync(this.filePath).size
      : 0;
  }

  appendLine(line: string): void {
    const lineBytes = Buffer.byteLength(line, "utf8") + 1; // + newline
    if (this.currentSize >= 0 && this.currentSize + lineBytes > this.maxBytes) {
      this.rotate();
    }
    fs.appendFileSync(this.filePath, `${line}\n`, "utf8");
    this.currentSize += lineBytes;
  }

  private rotate(): void {
    const oldest = `${this.filePath}.${this.maxFiles}`;
    if (fs.existsSync(oldest)) {
      fs.rmSync(oldest, { force: true });
    }
    for (let index = this.maxFiles - 1; index >= 1; index -= 1) {
      const source = `${this.filePath}.${index}`;
      if (fs.existsSync(source)) {
        fs.renameSync(source, `${this.filePath}.${index + 1}`);
      }
    }
    if (fs.existsSync(this.filePath)) {
      fs.renameSync(this.filePath, `${this.filePath}.1`);
    }
    this.currentSize = 0;
  }

  currentFilePath(): string {
    return this.filePath;
  }
}

export interface RunnerLoggerOptions {
  sink?: LogSink;
  stdout?: boolean;
  stdoutWrite?: (line: string) => void;
  now?: () => string;
  instanceId?: string;
  baseFields?: Record<string, unknown>;
}

/**
 * Structured JSON-lines logger. Every record is a single JSON object with a
 * timestamp, level, event name and structured fields.
 */
export class RunnerLogger {
  private readonly sink: LogSink | null;
  private readonly stdout: boolean;
  private readonly stdoutWrite: (line: string) => void;
  private readonly now: () => string;
  private readonly instanceId: string | undefined;
  private readonly baseFields: Record<string, unknown>;
  private closed = false;

  constructor(options: RunnerLoggerOptions = {}) {
    this.sink = options.sink ?? null;
    this.stdout = options.stdout ?? false;
    this.stdoutWrite = options.stdoutWrite ?? ((line) => console.log(line));
    this.now = options.now ?? (() => new Date().toISOString());
    this.instanceId = options.instanceId;
    this.baseFields = options.baseFields ?? {};
  }

  static createFromFile(options: {
    filePath: string;
    maxBytes: number;
    maxFiles: number;
    stdout?: boolean;
    instanceId?: string;
  }): RunnerLogger {
    return new RunnerLogger({
      sink: new FileLogSink({
        filePath: options.filePath,
        maxBytes: options.maxBytes,
        maxFiles: options.maxFiles,
      }),
      stdout: options.stdout ?? false,
      instanceId: options.instanceId,
    });
  }

  info(event: string, fields: Record<string, unknown> = {}): void {
    this.emit("info", event, fields);
  }

  warn(event: string, fields: Record<string, unknown> = {}): void {
    this.emit("warn", event, fields);
  }

  error(event: string, fields: Record<string, unknown> = {}): void {
    this.emit("error", event, fields);
  }

  isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    this.closed = true;
  }

  private emit(
    level: RunnerLogLevel,
    event: string,
    fields: Record<string, unknown>
  ): void {
    if (this.closed) {
      return;
    }
    const record: LogRecord = {
      ts: this.now(),
      level,
      event,
      ...this.baseFields,
      ...(this.instanceId ? { instanceId: this.instanceId } : {}),
      ...fields,
    };
    let line: string;
    try {
      line = JSON.stringify(record);
    } catch {
      line = JSON.stringify({
        ts: record.ts,
        level,
        event,
        error: "log_record_not_serializable",
      });
    }
    if (this.sink) {
      try {
        this.sink.appendLine(line);
      } catch {
        // Logging must never crash the runner.
      }
    }
    if (this.stdout) {
      try {
        this.stdoutWrite(line);
      } catch {
        // Ignore stdout failures (e.g. EPIPE when piping).
      }
    }
  }
}