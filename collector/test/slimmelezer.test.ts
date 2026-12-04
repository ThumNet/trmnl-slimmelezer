import { describe, expect, test } from "bun:test";
import type { CollectorConfig } from "../src/contract";
import { openStore } from "../src/db";
import { Poller } from "../src/poller";
import { fetchReading } from "../src/slimmelezer";

const TEST_CFG: CollectorConfig = {
  slimmelezerUrl: "http://slimmelezer.local",
  pollSec: 60,
  tzDisplay: "Europe/Amsterdam",
  maxGapSec: 300,
  staleMin: 10,
  dbPath: ":memory:",
  port: 8080,
  sensors: {
    inT1: "/sensor/in_t1",
    inT2: "/sensor/in_t2",
    outT1: "/sensor/out_t1",
    outT2: "/sensor/out_t2",
    gas: "/sensor/gas",
  },
};

function makeFetchMock(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    return Promise.resolve(handler(url, init));
  }) as typeof fetch;
}

describe("fetchReading", () => {
  test("parses all 5 sensors when all endpoints return valid ESPHome JSON", async () => {
    const values: Record<string, number> = {
      "http://slimmelezer.local/sensor/in_t1": 1234.56,
      "http://slimmelezer.local/sensor/in_t2": 2345.67,
      "http://slimmelezer.local/sensor/out_t1": 345.12,
      "http://slimmelezer.local/sensor/out_t2": 456.78,
      "http://slimmelezer.local/sensor/gas": 789.01,
    };

    const fetchFn = makeFetchMock((url) => {
      const val = values[url];
      return new Response(JSON.stringify({ id: "sensor", value: val }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const result = await fetchReading(TEST_CFG, {
      fetchFn,
      nowSec: 1_700_000_000,
    });

    expect(result.errors).toEqual([]);
    expect(result.reading).toEqual({
      ts: 1_700_000_000,
      e_in_t1: 1234.56,
      e_in_t2: 2345.67,
      e_out_t1: 345.12,
      e_out_t2: 456.78,
      gas: 789.01,
    });
  });

  test("handles partial sensor 404 without throwing", async () => {
    const fetchFn = makeFetchMock((url) => {
      if (url.endsWith("/sensor/gas") || url.endsWith("/sensor/out_t2")) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(JSON.stringify({ value: 42.5 }), { status: 200 });
    });

    const result = await fetchReading(TEST_CFG, {
      fetchFn,
      nowSec: 1_700_000_060,
    });

    expect(result.reading).toEqual({
      ts: 1_700_000_060,
      e_in_t1: 42.5,
      e_in_t2: 42.5,
      e_out_t1: 42.5,
      e_out_t2: null,
      gas: null,
    });
    expect(result.errors).toHaveLength(2);
    expect(result.errors.some((e) => e.includes("outT2: HTTP 404"))).toBe(true);
    expect(result.errors.some((e) => e.includes("gas: HTTP 404"))).toBe(true);
  });

  test("handles non-JSON response body gracefully", async () => {
    const fetchFn = makeFetchMock((url) => {
      if (url.endsWith("/sensor/in_t1")) {
        return new Response("<html>502 Bad Gateway</html>", { status: 200 });
      }
      return new Response(JSON.stringify({ value: 10 }), { status: 200 });
    });

    const result = await fetchReading(TEST_CFG, {
      fetchFn,
      nowSec: 1_700_000_120,
    });

    expect(result.reading.e_in_t1).toBeNull();
    expect(result.reading.e_in_t2).toBe(10);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("inT1: invalid JSON");
  });

  test("handles timeout/abort errors per sensor without throwing", async () => {
    const fetchFn = makeFetchMock((url, init) => {
      if (url.endsWith("/sensor/in_t2")) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(
              init.signal?.reason ?? new DOMException("Aborted", "AbortError"),
            );
          });
        });
      }
      return new Response(JSON.stringify({ value: 15 }), { status: 200 });
    });

    const result = await fetchReading(TEST_CFG, {
      fetchFn,
      timeoutMs: 25,
      nowSec: 1_700_000_180,
    });

    expect(result.reading.e_in_t2).toBeNull();
    expect(result.reading.e_in_t1).toBe(15);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("inT2:");
  });

  test("treats NaN, null, string, and missing value fields as errors", async () => {
    const fetchFn = makeFetchMock((url) => {
      if (url.endsWith("/sensor/in_t1")) {
        return new Response(JSON.stringify({ value: Number.NaN }), {
          status: 200,
        });
      }
      if (url.endsWith("/sensor/in_t2")) {
        return new Response(JSON.stringify({ value: "NaN" }), { status: 200 });
      }
      if (url.endsWith("/sensor/out_t1")) {
        return new Response(JSON.stringify({ state: "10.0" }), { status: 200 });
      }
      if (url.endsWith("/sensor/out_t2")) {
        return new Response(JSON.stringify({ value: null }), { status: 200 });
      }
      return new Response(JSON.stringify({ value: 5.5 }), { status: 200 });
    });

    const result = await fetchReading(TEST_CFG, {
      fetchFn,
      nowSec: 1_700_000_240,
    });

    expect(result.reading).toEqual({
      ts: 1_700_000_240,
      e_in_t1: null,
      e_in_t2: null,
      e_out_t1: null,
      e_out_t2: null,
      gas: 5.5,
    });
    expect(result.errors).toHaveLength(4);
  });
});

describe("Poller", () => {
  test("persists readings, updates meta, and prunes at most once per 24h", async () => {
    const store = openStore(":memory:");
    try {
      // Seed an old reading older than 35 days relative to t0
      const t0 = 1_700_000_000;
      const oldTs = t0 - 36 * 86_400;
      store.insertReading({
        ts: oldTs,
        e_in_t1: 1,
        e_in_t2: 2,
        e_out_t1: 0,
        e_out_t2: 0,
        gas: 1,
      });

      const okFetch = makeFetchMock(
        () => new Response(JSON.stringify({ value: 100 }), { status: 200 }),
      );
      const poller = new Poller({
        store,
        cfg: TEST_CFG,
        fetchFn: okFetch,
        onPruneDays: 35,
      });

      await poller.tick(t0);

      expect(store.getMeta("last_ok_ts")).toBe(String(t0));
      expect(store.getMeta("last_error")).toBeNull();
      expect(store.getMeta("last_prune_ts")).toBe(String(t0));
      expect(store.getReadingsSince(0).map((r) => r.ts)).toEqual([t0]);

      // Insert another old row and tick 1 hour later: should NOT prune yet (< 24h)
      store.insertReading({
        ts: oldTs + 10,
        e_in_t1: 1,
        e_in_t2: 2,
        e_out_t1: 0,
        e_out_t2: 0,
        gas: 1,
      });
      await poller.tick(t0 + 3600);
      expect(store.getReadingsSince(0).map((r) => r.ts)).toEqual([
        oldTs + 10,
        t0,
        t0 + 3600,
      ]);

      // Tick 24h later: should prune now
      await poller.tick(t0 + 86_400);
      expect(store.getReadingsSince(0).map((r) => r.ts)).toEqual([
        t0,
        t0 + 3600,
        t0 + 86_400,
      ]);
    } finally {
      store.close();
    }
  });

  test("records last_error and skips insert when all sensors fail", async () => {
    const store = openStore(":memory:");
    try {
      const failFetch = makeFetchMock(
        () => new Response("Unavailable", { status: 503 }),
      );
      const poller = new Poller({
        store,
        cfg: TEST_CFG,
        fetchFn: failFetch,
      });

      await poller.tick(1_700_000_000);

      expect(store.getReadingsSince(0)).toEqual([]);
      expect(store.getMeta("last_ok_ts")).toBeNull();
      expect(store.getMeta("last_error")).toContain("HTTP 503");
    } finally {
      store.close();
    }
  });
});
