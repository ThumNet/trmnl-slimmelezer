import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfig } from "../src/config";
import type {
  CollectorConfig,
  HealthPayload,
  HourState,
  PayloadStatus,
  TrmnlPayload,
} from "../src/contract";
import { openStore } from "../src/db";
import { buildPayloadFromStore, getHealthFromStore } from "../src/main";
import { createPoller } from "../src/poller";
import { createServer } from "../src/server";

const TEST_CFG: CollectorConfig = {
  slimmelezerUrl: "http://slimmelezer.local",
  pollSec: 60,
  tzDisplay: "Europe/Amsterdam",
  maxGapSec: 300,
  staleMin: 10,
  dbPath: ":memory:",
  port: 0,
  sensors: {
    inT1: "/sensor/Energy%20Consumed%20Tariff%201",
    inT2: "/sensor/Energy%20Consumed%20Tariff%202",
    outT1: "/sensor/Energy%20Produced%20Tariff%201",
    outT2: "/sensor/Energy%20Produced%20Tariff%202",
    gas: "/sensor/Gas%20Consumed",
  },
};

function makeFakeFetch(
  getCounters: () => {
    inT1: number;
    inT2: number;
    outT1: number;
    outT2: number;
    gas: number;
  } | null,
): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input.toString();
    const counters = getCounters();
    if (counters === null) {
      return new Response("upstream down", { status: 503 });
    }
    const map: Record<string, number> = {
      [TEST_CFG.sensors.inT1]: counters.inT1,
      [TEST_CFG.sensors.inT2]: counters.inT2,
      [TEST_CFG.sensors.outT1]: counters.outT1,
      [TEST_CFG.sensors.outT2]: counters.outT2,
      [TEST_CFG.sensors.gas]: counters.gas,
    };
    const path = new URL(url).pathname;
    const value = map[path];
    if (value === undefined) {
      return new Response("not found", { status: 404 });
    }
    return new Response(JSON.stringify({ value }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
}

describe("end-to-end collector pipeline", () => {
  test("poller -> sqlite -> computeSeries -> HTTP server lifecycle", async () => {
    const store = openStore(":memory:");
    let nowSec = Math.floor(Date.parse("2026-05-15T16:40:00Z") / 1000);
    let counters: {
      inT1: number;
      inT2: number;
      outT1: number;
      outT2: number;
      gas: number;
    } | null = {
      inT1: 1000,
      inT2: 2000,
      outT1: 500,
      outT2: 800,
      gas: 300,
    };

    const poller = createPoller({
      store,
      cfg: TEST_CFG,
      fetchFn: makeFakeFetch(() => counters),
    });

    const server = createServer({
      port: 0,
      hostname: "127.0.0.1",
      buildPayload: () => buildPayloadFromStore(store, TEST_CFG, nowSec),
      getHealth: () => getHealthFromStore(store, TEST_CFG, nowSec),
    });

    try {
      const base = `http://127.0.0.1:${server.port}`;

      // 1. Before any readings: starting payload and unhealthy /health (503).
      const initHealthRes = await fetch(`${base}/health`);
      expect(initHealthRes.status).toBe(503);
      const initHealth = (await initHealthRes.json()) as HealthPayload;
      expect(initHealth).toEqual({ ok: false, last_ok_ts: null });

      const initRes = await fetch(`${base}/api/trmnl`);
      expect(initRes.status).toBe(200);
      const initPayload = (await initRes.json()) as TrmnlPayload;
      expect(initPayload.v).toBe(1);
      expect(initPayload.status).toBe("starting");
      expect(initPayload.hours).toHaveLength(24);
      expect(initPayload.coverage_hours).toBe(0);

      // 2. Poll two consecutive minutes -> starting with non-null deltas + healthy 200.
      await poller.tick(nowSec);
      nowSec += 60;
      counters = {
        inT1: 1000.4,
        inT2: 2000.6,
        outT1: 500.2,
        outT2: 800.3,
        gas: 300.15,
      };
      await poller.tick(nowSec);

      const healthRes = await fetch(`${base}/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as HealthPayload;
      expect(health).toEqual({ ok: true, last_ok_ts: nowSec });

      const partialRes = await fetch(`${base}/api/trmnl`);
      expect(partialRes.status).toBe(200);
      const partialPayload = (await partialRes.json()) as TrmnlPayload;
      expect(partialPayload.v).toBe(1);
      expect(partialPayload.status).toBe("starting");
      expect(partialPayload.hours).toHaveLength(24);
      expect(partialPayload.coverage_hours).toBe(1);
      const currentBucket = partialPayload.hours[23];
      expect(currentBucket?.state).toBe("partial");
      expect(currentBucket?.in).toBe(1);
      expect(currentBucket?.out).toBe(0.5);
      expect(currentBucket?.gas).toBe(0.15);

      // 3. Backfill 25h of continuous readings so coverage hits 24/24 -> status "ok".
      const seedStart = nowSec - 25 * 3600;
      for (let ts = seedStart; ts < nowSec - 60; ts += 180) {
        const steps = (ts - seedStart) / 180;
        store.insertReading({
          ts,
          e_in_t1: 900 + steps * 0.05,
          e_in_t2: 1900 + steps * 0.05,
          e_out_t1: 450 + steps * 0.02,
          e_out_t2: 750 + steps * 0.03,
          gas: 280 + steps * 0.01,
        });
      }

      const okRes = await fetch(`${base}/api/trmnl`);
      expect(okRes.status).toBe(200);
      const okPayload = (await okRes.json()) as TrmnlPayload;
      expect(okPayload.status).toBe("ok");
      expect(okPayload.coverage_hours).toBe(24);
      expect(okPayload.error).toBeNull();
      for (const h of okPayload.hours) {
        expect(h.in).not.toBeNull();
        expect(h.out).not.toBeNull();
        expect(h.gas).not.toBeNull();
      }

      // 4. Advance clock past stale/health threshold without polling -> stale + 503.
      nowSec += 15 * 60;
      const staleHealthRes = await fetch(`${base}/health`);
      expect(staleHealthRes.status).toBe(503);
      const staleHealth = (await staleHealthRes.json()) as HealthPayload;
      expect(staleHealth.ok).toBe(false);

      const staleRes = await fetch(`${base}/api/trmnl`);
      expect(staleRes.status).toBe(200);
      const stalePayload = (await staleRes.json()) as TrmnlPayload;
      expect(stalePayload.status).toBe("stale");
      expect(stalePayload.error).not.toBeNull();

      // 5. Upstream failure sets error status.
      counters = null;
      await poller.tick(nowSec);
      const errRes = await fetch(`${base}/api/trmnl`);
      expect(errRes.status).toBe(200);
      const errPayload = (await errRes.json()) as TrmnlPayload;
      expect(errPayload.status).toBe("error");
      expect(errPayload.error).toContain("HTTP 503");
    } finally {
      server.stop(true);
      store.close();
    }
  });

  test("loadConfig rejects SLIMMELEZER_URL with embedded userinfo", () => {
    expect(() =>
      loadConfig({ SLIMMELEZER_URL: "http://user:pass@slimmelezer.local" }),
    ).toThrow(/credentials/i);
    expect(() =>
      loadConfig({ SLIMMELEZER_URL: "http://user@slimmelezer.local" }),
    ).toThrow(/credentials/i);
  });

  test("loadConfig never leaks credentials when SLIMMELEZER_URL is invalid", () => {
    let thrown: unknown;
    try {
      loadConfig({ SLIMMELEZER_URL: "http://secretuser:secretpass@bad host" });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    const msg = (thrown as Error).message;
    expect(msg).not.toContain("secretuser");
    expect(msg).not.toContain("secretpass");
  });

  test("getHealthFromStore respects staleMin regardless of pollSec", () => {
    const store = openStore(":memory:");
    try {
      const lastOk = 1_700_000_000;
      store.setMeta("last_ok_ts", String(lastOk));

      // Even with a 1-hour poll interval, staleMin=10 fails health after >10m.
      const cfg = { ...TEST_CFG, pollSec: 3600, staleMin: 10 };
      expect(getHealthFromStore(store, cfg, lastOk + 10 * 60)).toEqual({
        ok: true,
        last_ok_ts: lastOk,
      });
      expect(getHealthFromStore(store, cfg, lastOk + 10 * 60 + 1)).toEqual({
        ok: false,
        last_ok_ts: lastOk,
      });
    } finally {
      store.close();
    }
  });
});

const VALID_STATUSES = new Set<PayloadStatus>([
  "ok",
  "stale",
  "starting",
  "error",
]);
const VALID_HOUR_STATES = new Set<HourState>(["ok", "partial", "gap", "empty"]);
const FIXTURE_NAMES = [
  "ok.json",
  "starting.json",
  "gaps.json",
  "stale.json",
  "dst.json",
] as const;

describe("root TRMNL fixtures validation", () => {
  const fixturesDir = resolve(import.meta.dir, "../../fixtures");

  for (const name of FIXTURE_NAMES) {
    test(`fixtures/${name} satisfies TrmnlPayload contract invariants`, () => {
      const raw = readFileSync(resolve(fixturesDir, name), "utf8");
      const data = JSON.parse(raw) as TrmnlPayload;

      expect(data.v).toBe(1);
      expect(Number.isNaN(Date.parse(data.generated_at))).toBe(false);
      expect(typeof data.tz).toBe("string");
      expect(data.tz.length).toBeGreaterThan(0);
      expect(VALID_STATUSES.has(data.status)).toBe(true);
      expect(typeof data.updated_label).toBe("string");

      // Chart config
      expect(data.chart.w).toBeGreaterThan(0);
      expect(data.chart.h_elec).toBeGreaterThan(0);
      expect(data.chart.h_gas).toBeGreaterThan(0);
      expect(data.chart.bar_w).toBeGreaterThan(0);
      expect(data.chart.gap_px).toBeGreaterThanOrEqual(0);
      expect(data.chart.elec_max).toBeGreaterThan(0);
      expect(data.chart.gas_max).toBeGreaterThan(0);
      expect(data.chart.elec_unit).toBe("kWh");
      expect(data.chart.gas_unit).toBe("m³");

      const maxHalfElec = Math.floor(data.chart.h_elec / 2);

      // 24 hourly buckets
      expect(Array.isArray(data.hours)).toBe(true);
      expect(data.hours).toHaveLength(24);

      let expectedCoverage = 0;
      for (const h of data.hours) {
        expect(typeof h.label).toBe("string");
        expect(h.label.length).toBeGreaterThan(0);
        expect(VALID_HOUR_STATES.has(h.state)).toBe(true);

        expect(Number.isInteger(h.h_in)).toBe(true);
        expect(Number.isInteger(h.h_out)).toBe(true);
        expect(Number.isInteger(h.h_gas)).toBe(true);
        expect(h.h_in).toBeGreaterThanOrEqual(0);
        expect(h.h_in).toBeLessThanOrEqual(maxHalfElec);
        expect(h.h_out).toBeGreaterThanOrEqual(0);
        expect(h.h_out).toBeLessThanOrEqual(maxHalfElec);
        expect(h.h_gas).toBeGreaterThanOrEqual(0);
        expect(h.h_gas).toBeLessThanOrEqual(data.chart.h_gas);

        if (h.state === "gap" || h.state === "empty") {
          expect(h.in).toBeNull();
          expect(h.out).toBeNull();
          expect(h.gas).toBeNull();
          expect(h.h_in).toBe(0);
          expect(h.h_out).toBe(0);
          expect(h.h_gas).toBe(0);
        } else {
          expectedCoverage += 1;
          expect(typeof h.in).toBe("number");
          expect(typeof h.out).toBe("number");
          expect(typeof h.gas).toBe("number");
          expect(h.in as number).toBeGreaterThanOrEqual(0);
          expect(h.out as number).toBeGreaterThanOrEqual(0);
          expect(h.gas as number).toBeGreaterThanOrEqual(0);
        }
      }

      expect(data.coverage_hours).toBe(expectedCoverage);

      // Daily totals
      for (const day of [data.today, data.yesterday]) {
        expect(typeof day.in).toBe("number");
        expect(typeof day.out).toBe("number");
        expect(typeof day.net).toBe("number");
        expect(typeof day.gas).toBe("number");
        expect(typeof day.complete).toBe("boolean");
        expect(day.in).toBeGreaterThanOrEqual(0);
        expect(day.out).toBeGreaterThanOrEqual(0);
        expect(day.gas).toBeGreaterThanOrEqual(0);
        expect(Math.abs(day.net - (day.in - day.out))).toBeLessThan(1e-6);
      }
    });
  }

  test("scenario-specific fixture assertions", () => {
    const load = (name: string) =>
      JSON.parse(
        readFileSync(resolve(fixturesDir, name), "utf8"),
      ) as TrmnlPayload;

    expect(load("ok.json").status).toBe("ok");
    expect(load("starting.json").status).toBe("starting");
    expect(load("starting.json").hours.some((h) => h.state === "empty")).toBe(
      true,
    );
    expect(load("gaps.json").hours.some((h) => h.state === "gap")).toBe(true);
    expect(load("stale.json").status).toBe("stale");
    expect(load("stale.json").error).not.toBeNull();

    const dstLabels = load("dst.json").hours.map((h) => h.label);
    expect(dstLabels).toContain("02a");
    expect(dstLabels).toContain("02b");
  });
});
