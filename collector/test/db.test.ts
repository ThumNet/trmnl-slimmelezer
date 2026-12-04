import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Reading } from "../src/contract";
import { ReadingStore, openStore } from "../src/db";

describe("ReadingStore", () => {
  const stores: ReadingStore[] = [];
  const tempDirs: string[] = [];

  afterEach(() => {
    while (stores.length > 0) {
      stores.pop()?.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function createMemoryStore(): ReadingStore {
    const store = openStore(":memory:");
    stores.push(store);
    return store;
  }

  test("inserts readings and queries by range in ascending ts order", () => {
    const store = createMemoryStore();
    const r1: Reading = {
      ts: 1_700_000_060,
      e_in_t1: 100.1,
      e_in_t2: 200.2,
      e_out_t1: 10.5,
      e_out_t2: 20.5,
      gas: 50.25,
    };
    const r2: Reading = {
      ts: 1_700_000_000,
      e_in_t1: 100.0,
      e_in_t2: 200.0,
      e_out_t1: 10.0,
      e_out_t2: 20.0,
      gas: 50.0,
    };
    const r3: Reading = {
      ts: 1_700_000_120,
      e_in_t1: 100.2,
      e_in_t2: null,
      e_out_t1: null,
      e_out_t2: null,
      gas: null,
    };

    store.insertReading(r1);
    store.insertReading(r2);
    store.insertReading(r3);

    expect(store.getReadingsSince(1_700_000_000)).toEqual([r2, r1, r3]);
    expect(store.getReadingsSince(1_700_000_060)).toEqual([r1, r3]);
    expect(store.getReadingsSince(1_700_000_121)).toEqual([]);
  });

  test("replaces existing reading on duplicate timestamp", () => {
    const store = createMemoryStore();
    store.insertReading({
      ts: 1_700_000_000,
      e_in_t1: 10,
      e_in_t2: 20,
      e_out_t1: 0,
      e_out_t2: 0,
      gas: 5,
    });
    store.insertReading({
      ts: 1_700_000_000,
      e_in_t1: 11,
      e_in_t2: 21,
      e_out_t1: 1,
      e_out_t2: 2,
      gas: 6,
    });

    const rows = store.getReadingsSince(0);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      ts: 1_700_000_000,
      e_in_t1: 11,
      e_in_t2: 21,
      e_out_t1: 1,
      e_out_t2: 2,
      gas: 6,
    });
  });

  test("prunes readings strictly older than cutoffTs and returns deleted count", () => {
    const store = createMemoryStore();
    for (const ts of [100, 200, 300, 400]) {
      store.insertReading({
        ts,
        e_in_t1: ts,
        e_in_t2: null,
        e_out_t1: null,
        e_out_t2: null,
        gas: null,
      });
    }

    const deleted = store.pruneOlderThan(300);
    expect(deleted).toBe(2);
    expect(store.getReadingsSince(0).map((r) => r.ts)).toEqual([300, 400]);
  });

  test("gets, sets, overwrites, and deletes meta keys", () => {
    const store = createMemoryStore();

    expect(store.getMeta("last_ok_ts")).toBeNull();

    store.setMeta("last_ok_ts", "1700000000");
    expect(store.getMeta("last_ok_ts")).toBe("1700000000");

    store.setMeta("last_ok_ts", "1700000060");
    expect(store.getMeta("last_ok_ts")).toBe("1700000060");

    store.setMeta("last_ok_ts", null);
    expect(store.getMeta("last_ok_ts")).toBeNull();
  });

  test("creates parent directory for file-backed database", () => {
    const baseDir = mkdtempSync(join(tmpdir(), "slim-db-test-"));
    tempDirs.push(baseDir);

    const dbPath = join(baseDir, "nested", "dir", "slim.db");
    const store = new ReadingStore(dbPath);
    stores.push(store);

    store.setMeta("hello", "world");
    expect(store.getMeta("hello")).toBe("world");
  });
});
