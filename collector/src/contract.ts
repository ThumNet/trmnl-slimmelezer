/**
 * Frozen API & domain contract shared across the SlimmeLezer collector
 * (`series.ts`, `db.ts`, `server.ts`) and the TRMNL Liquid plugin (`src/full.liquid`).
 */

/** Overall collector/payload health state exposed to the TRMNL template. */
export type PayloadStatus = "ok" | "stale" | "starting" | "error";

/**
 * Per-hour aggregation quality state:
 * - `"ok"`: complete hour with continuous readings
 * - `"partial"`: current in-progress hour (or incomplete boundary hour)
 * - `"gap"`: one or more polling gaps (`> maxGapSec`) touched this hour
 * - `"empty"`: no readings recorded for this hour yet
 */
export type HourState = "ok" | "partial" | "gap" | "empty";

/**
 * Default chart pixel geometry for an 800×480 1-bit e-ink display.
 * Shared between `series.ts` (bar pre-scaling) and `src/full.liquid` (SVG layout).
 */
export const DEFAULT_CHART_GEOMETRY = {
  w: 760,
  h_elec: 150,
  h_gas: 90,
  bar_w: 28,
  gap_px: 3,
} as const;

/** Chart dimensions, bar geometry, and nice Y-axis ceilings for rendering. */
export interface ChartConfig {
  /** Total SVG chart width in pixels. */
  w: number;
  /** Total electricity SVG height in pixels (mirrored around `h_elec / 2`). */
  h_elec: number;
  /** Total gas SVG height in pixels (bars grow upward from bottom). */
  h_gas: number;
  /** Width of each hourly bar in pixels. */
  bar_w: number;
  /** Horizontal gap between adjacent hourly bars in pixels. */
  gap_px: number;
  /** Nice Y-axis maximum for electricity consumption and solar return (kWh). */
  elec_max: number;
  /** Display unit for electricity values. */
  elec_unit: "kWh";
  /** Nice Y-axis maximum for gas consumption (m³). */
  gas_max: number;
  /** Display unit for gas values. */
  gas_unit: "m³";
}

/** Single hourly bucket in the 24-hour rolling window (oldest first). */
export interface HourBucket {
  /** Local hour label formatted as `"00"`..`"23"` in `tz`. */
  label: string;
  /** Data completeness / quality indicator for this hour. */
  state: HourState;
  /** Electricity consumed from grid in kWh (`null` when `gap` or `empty`). */
  in: number | null;
  /** Solar/electricity returned to grid in kWh (`null` when `gap` or `empty`). */
  out: number | null;
  /** Gas consumed in m³ (`null` when `gap` or `empty`). */
  gas: number | null;
  /** Pre-scaled integer bar height in px (`0..Math.floor(chart.h_elec / 2)`), drawn above midline. */
  h_in: number;
  /** Pre-scaled integer bar height in px (`0..Math.floor(chart.h_elec / 2)`), drawn below midline. */
  h_out: number;
  /** Pre-scaled integer bar height in px (`0..chart.h_gas`), drawn upward from bottom. */
  h_gas: number;
}

/** Local calendar-day energy summary (`today` or `yesterday`). */
export interface DailyTotal {
  /** Total electricity consumed from grid in kWh. */
  in: number;
  /** Total electricity returned to grid in kWh. */
  out: number;
  /** Net electricity (`in - out`) in kWh. */
  net: number;
  /** Total gas consumed in m³. */
  gas: number;
  /** `true` when all hours of the local day are complete with no gaps. */
  complete: boolean;
}

/** Response body returned by `GET /api/trmnl` and consumed by Kuroshiro's Liquid template. */
export interface TrmnlPayload {
  /** Schema version. */
  v: 1;
  /** ISO 8601 UTC timestamp when this payload was generated. */
  generated_at: string;
  /** IANA timezone used for hour labels and daily boundaries (e.g. `"Europe/Amsterdam"`). */
  tz: string;
  /** Overall payload status. */
  status: PayloadStatus;
  /** Minutes elapsed since the most recent reading (`null` if no readings exist). */
  last_reading_age_min: number | null;
  /** Short local time string for the display header (e.g. `"18:42"`). */
  updated_label: string;
  /** Chart layout dimensions and Y-axis scaling metadata. */
  chart: ChartConfig;
  /** Rolling 24-hour buckets ordered oldest first. */
  hours: HourBucket[];
  /** Totals for the current local calendar day. */
  today: DailyTotal;
  /** Totals for the previous local calendar day. */
  yesterday: DailyTotal;
  /** Count of buckets in `hours` with `state` of `"ok"` or `"partial"`. */
  coverage_hours: number;
  /** Human-readable error message when `status` is `"error"` or `"stale"`, else `null`. */
  error: string | null;
}

/** Response body returned by `GET /health`. */
export interface HealthPayload {
  /** `true` when collector is healthy and readings are fresh (HTTP 200), else `false` (HTTP 503). */
  ok: boolean;
  /** Unix epoch timestamp (seconds) of the last successful SlimmeLezer poll, or `null`. */
  last_ok_ts: number | null;
}

/** Raw cumulative smart-meter snapshot stored in SQLite (`reading` table). */
export interface Reading {
  /** Unix epoch timestamp in seconds (UTC). */
  ts: number;
  /** Cumulative electricity consumed, tariff 1 (kWh), or `null` if unavailable. */
  e_in_t1: number | null;
  /** Cumulative electricity consumed, tariff 2 (kWh), or `null` if unavailable. */
  e_in_t2: number | null;
  /** Cumulative electricity returned, tariff 1 (kWh), or `null` if unavailable. */
  e_out_t1: number | null;
  /** Cumulative electricity returned, tariff 2 (kWh), or `null` if unavailable. */
  e_out_t2: number | null;
  /** Cumulative gas consumed (m³), or `null` if unavailable. */
  gas: number | null;
}

/** Configuration passed into pure time-series computation (`computeSeries`). */
export interface SeriesConfig {
  /** Maximum allowed seconds between consecutive readings before flagging a gap. */
  maxGapSec: number;
  /** Minutes without a new reading before status transitions to `"stale"`. */
  staleMin: number;
  /** Optional override for `chart.w` (defaults to `DEFAULT_CHART_GEOMETRY.w`). */
  chartWidth?: number;
  /** Optional override for `chart.h_elec` (defaults to `DEFAULT_CHART_GEOMETRY.h_elec`). */
  elecHeight?: number;
  /** Optional override for `chart.h_gas` (defaults to `DEFAULT_CHART_GEOMETRY.h_gas`). */
  gasHeight?: number;
  /** Optional override for `chart.bar_w` (defaults to `DEFAULT_CHART_GEOMETRY.bar_w`). */
  barWidth?: number;
  /** Optional override for `chart.gap_px` (defaults to `DEFAULT_CHART_GEOMETRY.gap_px`). */
  gapPx?: number;
}

/** Full runtime configuration parsed from environment variables in `config.ts`. */
export interface CollectorConfig {
  /** Base URL of the local SlimmeLezer ESPHome HTTP server (e.g. `"http://slimmelezer.local"`). */
  slimmelezerUrl: string;
  /** Polling interval in seconds. */
  pollSec: number;
  /** IANA timezone for local display labels and day rollovers (e.g. `"Europe/Amsterdam"`). */
  tzDisplay: string;
  /** Maximum allowed gap between consecutive readings in seconds before marking an hour as `"gap"`. */
  maxGapSec: number;
  /** Minutes since last reading before marking payload `"stale"` and `/health` unhealthy. */
  staleMin: number;
  /** Path to the SQLite database file (e.g. `"/data/slim.db"`). */
  dbPath: string;
  /** HTTP server listen port. */
  port: number;
  /** ESPHome REST sensor endpoint paths on SlimmeLezer. */
  sensors: {
    inT1: string;
    inT2: string;
    outT1: string;
    outT2: string;
    gas: string;
  };
}
