import { afterEach, describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config";
import {
  DEFAULT_CHART_GEOMETRY,
  type HealthPayload,
  type TrmnlPayload,
} from "../src/contract";
import { createServer } from "../src/server";

const SAMPLE_PAYLOAD: TrmnlPayload = {
  v: 1,
  generated_at: "2026-12-04T12:00:00.000Z",
  tz: "Europe/Amsterdam",
  status: "ok",
  last_reading_age_min: 1,
  updated_label: "13:00",
  chart: {
    ...DEFAULT_CHART_GEOMETRY,
    elec_max: 2,
    elec_unit: "kWh",
    gas_max: 1,
    gas_unit: "m³",
  },
  hours: [],
  today: { in: 4.5, out: 1.2, net: 3.3, gas: 2.1, complete: false },
  yesterday: { in: 8.0, out: 2.0, net: 6.0, gas: 3.5, complete: true },
  coverage_hours: 24,
  error: null,
};

describe("createServer", () => {
  let server: ReturnType<typeof createServer> | null = null;

  afterEach(() => {
    if (server) {
      server.stop(true);
      server = null;
    }
  });

  test("GET /api/trmnl returns 200 JSON with no-store Cache-Control", async () => {
    server = createServer({
      port: 0,
      buildPayload: () => SAMPLE_PAYLOAD,
      getHealth: () => ({ ok: true, last_ok_ts: 1_700_000_000 }),
    });

    const res = await fetch(`http://127.0.0.1:${server.port}/api/trmnl`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(
      "application/json; charset=utf-8",
    );
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual(SAMPLE_PAYLOAD);
  });

  test("GET /health returns 200 when healthy and 503 when unhealthy", async () => {
    let health: HealthPayload = { ok: true, last_ok_ts: 1_700_000_000 };
    server = createServer({
      port: 0,
      buildPayload: () => SAMPLE_PAYLOAD,
      getHealth: () => health,
    });

    const okRes = await fetch(`http://127.0.0.1:${server.port}/health`);
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true, last_ok_ts: 1_700_000_000 });

    health = { ok: false, last_ok_ts: null };
    const failRes = await fetch(`http://127.0.0.1:${server.port}/health`);
    expect(failRes.status).toBe(503);
    expect(await failRes.json()).toEqual({ ok: false, last_ok_ts: null });
  });

  test("unknown routes and non-GET methods return 404 JSON", async () => {
    server = createServer({
      port: 0,
      buildPayload: () => SAMPLE_PAYLOAD,
      getHealth: () => ({ ok: true, last_ok_ts: 1_700_000_000 }),
    });

    const res404 = await fetch(
      `http://127.0.0.1:${server.port}/does-not-exist`,
    );
    expect(res404.status).toBe(404);
    expect(await res404.json()).toEqual({ error: "Not found" });

    const postRes = await fetch(`http://127.0.0.1:${server.port}/api/trmnl`, {
      method: "POST",
    });
    expect(postRes.status).toBe(404);
    expect(await postRes.json()).toEqual({ error: "Not found" });
  });
});

describe("loadConfig", () => {
  test("applies defaults and strips trailing slash from SLIMMELEZER_URL", () => {
    const cfg = loadConfig({ SLIMMELEZER_URL: "http://slimmelezer.local///" });
    expect(cfg).toEqual({
      slimmelezerUrl: "http://slimmelezer.local",
      pollSec: 60,
      tzDisplay: "Europe/Amsterdam",
      maxGapSec: 300,
      staleMin: 10,
      dbPath: "/data/slim.db",
      port: 8080,
      sensors: {
        inT1: "/sensor/Energy%20Consumed%20Tariff%201",
        inT2: "/sensor/Energy%20Consumed%20Tariff%202",
        outT1: "/sensor/Energy%20Produced%20Tariff%201",
        outT2: "/sensor/Energy%20Produced%20Tariff%202",
        gas: "/sensor/Gas%20Consumed",
      },
    });
  });

  test("validates URL, numbers, and IANA timezone", () => {
    expect(() => loadConfig({})).toThrow("SLIMMELEZER_URL is required");
    expect(() => loadConfig({ SLIMMELEZER_URL: "not-a-url" })).toThrow(
      "SLIMMELEZER_URL must be a valid http/https URL",
    );
    expect(() =>
      loadConfig({ SLIMMELEZER_URL: "ftp://slimmelezer.local" }),
    ).toThrow("http or https");
    expect(() =>
      loadConfig({
        SLIMMELEZER_URL: "http://slimmelezer.local",
        POLL_SEC: "5",
      }),
    ).toThrow("POLL_SEC");
    expect(() =>
      loadConfig({
        SLIMMELEZER_URL: "http://slimmelezer.local",
        MAX_GAP_SEC: "30",
      }),
    ).toThrow("MAX_GAP_SEC");
    expect(() =>
      loadConfig({
        SLIMMELEZER_URL: "http://slimmelezer.local",
        STALE_MIN: "0",
      }),
    ).toThrow("STALE_MIN");
    expect(() =>
      loadConfig({
        SLIMMELEZER_URL: "http://slimmelezer.local",
        PORT: "70000",
      }),
    ).toThrow("PORT");
    expect(() =>
      loadConfig({
        SLIMMELEZER_URL: "http://slimmelezer.local",
        TZ_DISPLAY: "Mars/Olympus_Mons",
      }),
    ).toThrow("TZ_DISPLAY");
  });
});
