import type { CollectorConfig } from "./contract";
import type { ReadingStore } from "./db";
import { fetchReading } from "./slimmelezer";

const DEFAULT_PRUNE_DAYS = 35;
const SECONDS_PER_DAY = 86_400;

export interface PollerOptions {
  store: ReadingStore;
  cfg: CollectorConfig;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  onPruneDays?: number;
}

export class Poller {
  private readonly store: ReadingStore;
  private readonly cfg: CollectorConfig;
  private readonly fetchFn?: typeof fetch;
  private readonly timeoutMs?: number;
  private readonly pruneDays: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;
  private lastPruneTs: number | null = null;

  constructor(opts: PollerOptions) {
    this.store = opts.store;
    this.cfg = opts.cfg;
    this.fetchFn = opts.fetchFn;
    this.timeoutMs = opts.timeoutMs;
    this.pruneDays = opts.onPruneDays ?? DEFAULT_PRUNE_DAYS;
  }

  async tick(nowSec?: number): Promise<void> {
    if (this.inFlight) {
      return;
    }

    this.inFlight = true;
    const ts = nowSec ?? Math.floor(Date.now() / 1000);

    try {
      const { reading, errors } = await fetchReading(this.cfg, {
        fetchFn: this.fetchFn,
        timeoutMs: this.timeoutMs,
        nowSec: ts,
      });

      const hasAnyValue =
        reading.e_in_t1 !== null ||
        reading.e_in_t2 !== null ||
        reading.e_out_t1 !== null ||
        reading.e_out_t2 !== null ||
        reading.gas !== null;

      if (hasAnyValue) {
        this.store.insertReading(reading);
        this.store.setMeta("last_ok_ts", String(ts));
        this.store.setMeta(
          "last_error",
          errors.length > 0 ? errors.join("; ") : null,
        );
      } else {
        this.store.setMeta(
          "last_error",
          errors.length > 0 ? errors.join("; ") : "All sensors failed",
        );
      }

      this.maybePrune(ts);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      try {
        this.store.setMeta("last_error", message);
      } catch {
        // Never throw out of tick().
      }
    } finally {
      this.inFlight = false;
    }
  }

  private maybePrune(nowSec: number): void {
    if (this.lastPruneTs === null) {
      const stored = this.store.getMeta("last_prune_ts");
      const parsed = stored !== null ? Number(stored) : Number.NaN;
      this.lastPruneTs = Number.isFinite(parsed) ? parsed : 0;
    }

    if (nowSec - this.lastPruneTs >= SECONDS_PER_DAY) {
      const cutoffTs = nowSec - this.pruneDays * SECONDS_PER_DAY;
      this.store.pruneOlderThan(cutoffTs);
      this.lastPruneTs = nowSec;
      this.store.setMeta("last_prune_ts", String(nowSec));
    }
  }

  start(): void {
    if (this.timer !== null) {
      return;
    }
    void this.tick();
    this.timer = setInterval(() => {
      void this.tick();
    }, this.cfg.pollSec * 1000);
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

export function createPoller(opts: PollerOptions): Poller {
  return new Poller(opts);
}
