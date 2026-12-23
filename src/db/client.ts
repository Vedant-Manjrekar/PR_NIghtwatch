import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { loadConfig } from "@/config/env";
import { initializeSchema } from "@/db/schema";

interface GlobalDbCache {
  db?: Database.Database;
  dbPath?: string;
}

const globalForDb = globalThis as unknown as {
  __prNightwatchDbCache?: GlobalDbCache;
};

export function createDatabase(dbPath: string): Database.Database {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new Database(dbPath);
  if (dbPath !== ":memory:") {
    db.pragma("journal_mode = WAL");
  }
  db.pragma("busy_timeout = 5000");
  db.pragma("foreign_keys = ON");
  initializeSchema(db);
  return db;
}

export function getDb(customPath?: string): Database.Database {
  const targetPath = customPath ?? loadConfig().databasePath;
  const cache = globalForDb.__prNightwatchDbCache;

  if (cache?.db && cache.db.open && cache.dbPath === targetPath) {
    return cache.db;
  }

  if (cache?.db && cache.db.open) {
    cache.db.close();
  }

  const db = createDatabase(targetPath);
  globalForDb.__prNightwatchDbCache = { db, dbPath: targetPath };
  return db;
}

export function closeDb(): void {
  const cache = globalForDb.__prNightwatchDbCache;
  if (cache?.db && cache.db.open) {
    cache.db.close();
  }
  globalForDb.__prNightwatchDbCache = undefined;
}
