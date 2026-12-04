import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Reading } from "./contract";

interface MetaRow {
  v: string;
}

export class ReadingStore {
  private readonly db: Database;

  constructor(dbPath: string) {
    const isMemory = dbPath === ":memory:";
    if (!isMemory) {
      mkdirSync(dirname(dbPath), { recursive: true });
    }

    this.db = new Database(dbPath, { create: true });

    if (!isMemory) {
      this.db.exec("PRAGMA journal_mode = WAL;");
    }
    this.db.exec("PRAGMA busy_timeout = 5000;");

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS reading (
        ts INTEGER PRIMARY KEY,
        e_in_t1 REAL,
        e_in_t2 REAL,
        e_out_t1 REAL,
        e_out_t2 REAL,
        gas REAL
      );
      CREATE TABLE IF NOT EXISTS meta (
        k TEXT PRIMARY KEY,
        v TEXT
      );
    `);
  }

  insertReading(r: Reading): void {
    this.db
      .query(
        `INSERT OR REPLACE INTO reading (ts, e_in_t1, e_in_t2, e_out_t1, e_out_t2, gas)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
      )
      .run(r.ts, r.e_in_t1, r.e_in_t2, r.e_out_t1, r.e_out_t2, r.gas);
  }

  getReadingsSince(sinceTs: number): Reading[] {
    return this.db
      .query<Reading, [number]>(
        `SELECT ts, e_in_t1, e_in_t2, e_out_t1, e_out_t2, gas
         FROM reading
         WHERE ts >= ?1
         ORDER BY ts ASC`,
      )
      .all(sinceTs);
  }

  pruneOlderThan(cutoffTs: number): number {
    const result = this.db
      .query("DELETE FROM reading WHERE ts < ?1")
      .run(cutoffTs);
    return result.changes;
  }

  setMeta(k: string, v: string | null): void {
    if (v === null) {
      this.db.query("DELETE FROM meta WHERE k = ?1").run(k);
      return;
    }
    this.db
      .query("INSERT OR REPLACE INTO meta (k, v) VALUES (?1, ?2)")
      .run(k, v);
  }

  getMeta(k: string): string | null {
    const row = this.db
      .query<MetaRow, [string]>("SELECT v FROM meta WHERE k = ?1")
      .get(k);
    return row ? row.v : null;
  }

  close(): void {
    this.db.close();
  }
}

export function openStore(dbPath: string): ReadingStore {
  return new ReadingStore(dbPath);
}
