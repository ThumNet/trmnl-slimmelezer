import { loadConfig } from "./config";
import type { CollectorConfig, HealthPayload, TrmnlPayload } from "./contract";
import { type ReadingStore, openStore } from "./db";
import { createPoller } from "./poller";
import { computeSeries } from "./series";
import { createServer } from "./server";

/**
 * Lookback window in seconds for reading SQLite history:
 * 50 hours covers the 24h rolling chart plus a full 25h DST fall-back
 * "yesterday" and a boundary reading before local midnight.
 */
const LOOKBACK_SEC = 50 * 3600;

export function buildPayloadFromStore(
  store: ReadingStore,
  cfg: Pick<CollectorConfig, "tzDisplay" | "maxGapSec" | "staleMin">,
  nowSec = Math.floor(Date.now() / 1000),
): TrmnlPayload {
  const readings = store.getReadingsSince(nowSec - LOOKBACK_SEC);
  const lastError = store.getMeta("last_error");
  return computeSeries({
    readings,
    nowSec,
    tz: cfg.tzDisplay,
    cfg: {
      maxGapSec: cfg.maxGapSec,
      staleMin: cfg.staleMin,
    },
    lastError,
  });
}

export function getHealthFromStore(
  store: ReadingStore,
  cfg: Pick<CollectorConfig, "staleMin">,
  nowSec = Math.floor(Date.now() / 1000),
): HealthPayload {
  const raw = store.getMeta("last_ok_ts");
  const parsed = raw !== null ? Number(raw) : Number.NaN;
  const lastOkTs = Number.isFinite(parsed) ? parsed : null;
  const ok = lastOkTs !== null && nowSec - lastOkTs <= cfg.staleMin * 60;
  return { ok, last_ok_ts: lastOkTs };
}

function main(): void {
  const cfg = loadConfig();
  const store = openStore(cfg.dbPath);
  const poller = createPoller({ store, cfg });

  const server = createServer({
    port: cfg.port,
    buildPayload: () => buildPayloadFromStore(store, cfg),
    getHealth: () => getHealthFromStore(store, cfg),
  });

  poller.start();

  const sourceOrigin = new URL(cfg.slimmelezerUrl).origin;
  console.log(
    `slim-collector listening on :${server.port} (source=${sourceOrigin}, poll=${cfg.pollSec}s, tz=${cfg.tzDisplay}, db=${cfg.dbPath})`,
  );

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down...`);
    poller.stop();
    server.stop(true);
    store.close();
    process.exit(0);
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

if (import.meta.main) {
  main();
}
