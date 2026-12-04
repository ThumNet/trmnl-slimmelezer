import {
  type ChartConfig,
  DEFAULT_CHART_GEOMETRY,
  type DailyTotal,
  type HourBucket,
  type HourState,
  type PayloadStatus,
  type Reading,
  type SeriesConfig,
  type TrmnlPayload,
} from "./contract";
import { formatHourLabel, formatTimeLabel, getLocalDayBounds } from "./time";

export interface ComputeSeriesOptions {
  readings: readonly Reading[];
  nowSec: number;
  tz: string;
  cfg: SeriesConfig;
  lastError?: string | null;
}

type RawChannel = "e_in_t1" | "e_in_t2" | "e_out_t1" | "e_out_t2" | "gas";
type AggChannel = "in" | "out" | "gas";

const HOUR_SEC = 3600;
const WINDOW_HOURS = 24;
const PARTIAL_COVERAGE_THRESHOLD_SEC = HOUR_SEC * 0.9;
const NICE_STEPS = [1, 2, 2.5, 5] as const;
const RAW_CHANNELS: readonly RawChannel[] = [
  "e_in_t1",
  "e_in_t2",
  "e_out_t1",
  "e_out_t2",
  "gas",
];
const RAW_TO_AGG: Record<RawChannel, AggChannel> = {
  e_in_t1: "in",
  e_in_t2: "in",
  e_out_t1: "out",
  e_out_t2: "out",
  gas: "gas",
};

function round3(val: number): number {
  const rounded = Math.round(val * 1000) / 1000;
  return rounded === 0 ? 0 : rounded;
}

function clampInt(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(val)));
}

/**
 * Returns a clean human-readable Y-axis ceiling (`1, 2, 2.5, 5 × 10^n`)
 * that is `>= maxVal`, with a minimum floor of `1` when `maxVal <= 0`.
 */
export function niceCeiling(maxVal: number): number {
  if (!Number.isFinite(maxVal) || maxVal <= 0) {
    return 1;
  }
  const mag = 10 ** Math.floor(Math.log10(maxVal));
  const norm = maxVal / mag;
  for (const step of NICE_STEPS) {
    if (norm <= step) {
      return Number((step * mag).toPrecision(12));
    }
  }
  return Number((10 * mag).toPrecision(12));
}

function markGapRange(
  startTs: number,
  endTs: number,
  gapHours: Set<number>,
  bounds: { yesterdayStartSec: number; yesterdayEndSec: number },
): boolean {
  const firstGapHour = Math.floor(startTs / HOUR_SEC) * HOUR_SEC;
  const lastGapHour = Math.floor((endTs - 1) / HOUR_SEC) * HOUR_SEC;
  for (let h = firstGapHour; h <= lastGapHour; h += HOUR_SEC) {
    gapHours.add(h);
  }
  return startTs < bounds.yesterdayEndSec && endTs > bounds.yesterdayStartSec;
}

function buildHourLabels(
  bucketStarts: readonly number[],
  tz: string,
): string[] {
  const raw = bucketStarts.map((ts) => formatHourLabel(ts, tz));
  const labels = [...raw];
  for (let i = 1; i < raw.length; i++) {
    if (raw[i] === raw[i - 1]) {
      labels[i - 1] = `${raw[i - 1]}a`;
      labels[i] = `${raw[i]}b`;
    }
  }
  return labels;
}

/**
 * Pure, deterministic time-series computation turning raw cumulative smart-meter
 * readings into the pre-scaled 24-hour TRMNL payload.
 */
export function computeSeries(opts: ComputeSeriesOptions): TrmnlPayload {
  const { readings, nowSec, tz, cfg, lastError } = opts;

  // Defensively sort by ascending timestamp without mutating caller input.
  const sorted = [...readings].sort((a, b) => a.ts - b.ts);

  const currentHourStart = Math.floor(nowSec / HOUR_SEC) * HOUR_SEC;
  const windowStart = currentHourStart - (WINDOW_HOURS - 1) * HOUR_SEC;
  const windowEnd = currentHourStart + HOUR_SEC;

  const bucketStarts: number[] = [];
  for (let i = 0; i < WINDOW_HOURS; i++) {
    bucketStarts.push(windowStart + i * HOUR_SEC);
  }

  const bucketSums: Array<Record<AggChannel, number>> = Array.from(
    { length: WINDOW_HOURS },
    () => ({ in: 0, out: 0, gas: 0 }),
  );
  const gapHours = new Set<number>();

  const bounds = getLocalDayBounds(nowSec, tz);
  const todayRaw: Record<AggChannel, number> = { in: 0, out: 0, gas: 0 };
  const yesterdayRaw: Record<AggChannel, number> = { in: 0, out: 0, gas: 0 };
  let yesterdayHasGap = false;

  const earliestTs = sorted.length > 0 ? (sorted[0] as Reading).ts : null;
  const latestTs =
    sorted.length > 0 ? (sorted[sorted.length - 1] as Reading).ts : null;

  // Track overall sample presence and valid non-gap time coverage per 24h bucket.
  const hasAnySample = new Array<boolean>(WINDOW_HOURS).fill(false);
  const anyCoveredSec = new Array<number>(WINDOW_HOURS).fill(0);

  for (const reading of sorted) {
    if (reading.ts >= windowStart && reading.ts < windowEnd) {
      const idx = Math.floor((reading.ts - windowStart) / HOUR_SEC);
      hasAnySample[idx] = true;
    }
  }

  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1] as Reading;
    const b = sorted[i] as Reading;
    if (b.ts - a.ts <= 0 || b.ts - a.ts > cfg.maxGapSec) {
      continue;
    }
    const segStart = Math.max(a.ts, windowStart);
    const segEnd = Math.min(b.ts, windowEnd);
    if (segEnd <= segStart) {
      continue;
    }
    const startIdx = Math.floor((segStart - windowStart) / HOUR_SEC);
    const endIdx = Math.floor((segEnd - 1 - windowStart) / HOUR_SEC);
    for (let idx = startIdx; idx <= endIdx; idx++) {
      const bStart = windowStart + idx * HOUR_SEC;
      const bEnd = bStart + HOUR_SEC;
      const overlap = Math.min(segEnd, bEnd) - Math.max(segStart, bStart);
      anyCoveredSec[idx] = (anyCoveredSec[idx] as number) + overlap;
    }
  }

  let allChannelsCoverYesterday = sorted.length > 0;
  const minChannelCoveredSec = new Array<number>(WINDOW_HOURS).fill(HOUR_SEC);

  // Walk consecutive valid sample pairs individually for each of the 5 raw channels.
  for (const rawChannel of RAW_CHANNELS) {
    const aggChannel = RAW_TO_AGG[rawChannel];
    const chHasSample = new Array<boolean>(WINDOW_HOURS).fill(false);
    const chCoveredSec = new Array<number>(WINDOW_HOURS).fill(0);
    let firstValidTs: number | null = null;
    let prev: { ts: number; val: number } | null = null;

    for (const reading of sorted) {
      const val = reading[rawChannel];
      if (val === null) {
        continue;
      }

      if (firstValidTs === null) {
        firstValidTs = reading.ts;
      }

      if (reading.ts >= windowStart && reading.ts < windowEnd) {
        const idx = Math.floor((reading.ts - windowStart) / HOUR_SEC);
        chHasSample[idx] = true;
      }

      if (prev !== null) {
        const dt = reading.ts - prev.ts;
        if (dt > cfg.maxGapSec) {
          if (markGapRange(prev.ts, reading.ts, gapHours, bounds)) {
            yesterdayHasGap = true;
          }
        } else if (dt > 0) {
          const segStart = Math.max(prev.ts, windowStart);
          const segEnd = Math.min(reading.ts, windowEnd);
          if (segEnd > segStart) {
            const startIdx = Math.floor((segStart - windowStart) / HOUR_SEC);
            const endIdx = Math.floor((segEnd - 1 - windowStart) / HOUR_SEC);
            for (let idx = startIdx; idx <= endIdx; idx++) {
              const bStart = windowStart + idx * HOUR_SEC;
              const bEnd = bStart + HOUR_SEC;
              const overlap =
                Math.min(segEnd, bEnd) - Math.max(segStart, bStart);
              chCoveredSec[idx] = (chCoveredSec[idx] as number) + overlap;
            }
          }

          // Per-tariff reset detection: if delta < 0, re-baseline at reading
          // and assign nothing so a reset in one tariff is never masked by another.
          const delta = val - prev.val;
          if (delta >= 0) {
            // Exact-boundary attribution: attribute interval (prev.ts, reading.ts]
            // to the UTC hour and local day containing reading.ts - 1.
            const attrTs = reading.ts - 1;
            if (attrTs >= windowStart && attrTs < windowEnd) {
              const idx = Math.floor((attrTs - windowStart) / HOUR_SEC);
              (bucketSums[idx] as Record<AggChannel, number>)[aggChannel] +=
                delta;
            }
            if (attrTs >= bounds.todayStartSec && attrTs < bounds.todayEndSec) {
              todayRaw[aggChannel] += delta;
            } else if (
              attrTs >= bounds.yesterdayStartSec &&
              attrTs < bounds.yesterdayEndSec
            ) {
              yesterdayRaw[aggChannel] += delta;
            }
          }
        }
      }

      prev = { ts: reading.ts, val };
    }

    // Check permanently-NULL or leading/trailing NULL stretches for this channel.
    if (earliestTs !== null && latestTs !== null) {
      if (firstValidTs === null || prev === null) {
        allChannelsCoverYesterday = false;
        yesterdayHasGap = true;
      } else {
        if (firstValidTs - earliestTs > cfg.maxGapSec) {
          if (markGapRange(earliestTs, firstValidTs, gapHours, bounds)) {
            yesterdayHasGap = true;
          }
        }
        if (latestTs - prev.ts > cfg.maxGapSec) {
          if (markGapRange(prev.ts, latestTs, gapHours, bounds)) {
            yesterdayHasGap = true;
          }
        }
        if (
          firstValidTs > bounds.yesterdayStartSec ||
          prev.ts < bounds.yesterdayEndSec
        ) {
          allChannelsCoverYesterday = false;
        }
      }
    }

    // Any hour with readings that has no valid samples on this channel, or that
    // has valid intervals on other channels but zero valid intervals on this
    // channel, must be marked as a gap rather than reported as a false zero.
    for (let i = 0; i < WINDOW_HOURS; i++) {
      const hourHasInterval = (anyCoveredSec[i] as number) > 0;
      const hourHasReadings = (hasAnySample[i] as boolean) || hourHasInterval;
      const chCov = chCoveredSec[i] as number;
      if (
        chCov === 0 &&
        (hourHasInterval || (hourHasReadings && !(chHasSample[i] as boolean)))
      ) {
        gapHours.add(bucketStarts[i] as number);
      }
      minChannelCoveredSec[i] = Math.min(
        minChannelCoveredSec[i] as number,
        chCov,
      );
    }
  }

  // Determine per-bucket state and raw rounded values.
  const labels = buildHourLabels(bucketStarts, tz);
  const states: HourState[] = [];
  let maxElec = 0;
  let maxGas = 0;

  for (let i = 0; i < WINDOW_HOURS; i++) {
    const bStart = bucketStarts[i] as number;
    const cov = minChannelCoveredSec[i] as number;
    const hourHasReadings =
      (hasAnySample[i] as boolean) || (anyCoveredSec[i] as number) > 0;
    let state: HourState;
    if (gapHours.has(bStart)) {
      state = "gap";
    } else if (!hourHasReadings) {
      state = "empty";
    } else if (
      bStart === currentHourStart ||
      cov < PARTIAL_COVERAGE_THRESHOLD_SEC
    ) {
      state = "partial";
    } else {
      state = "ok";
    }
    states.push(state);

    if (state === "ok" || state === "partial") {
      const sums = bucketSums[i] as Record<AggChannel, number>;
      maxElec = Math.max(maxElec, round3(sums.in), round3(sums.out));
      maxGas = Math.max(maxGas, round3(sums.gas));
    }
  }

  // Pre-scale integer pixel bar heights.
  const chartW = cfg.chartWidth ?? DEFAULT_CHART_GEOMETRY.w;
  const hElec = cfg.elecHeight ?? DEFAULT_CHART_GEOMETRY.h_elec;
  const hGas = cfg.gasHeight ?? DEFAULT_CHART_GEOMETRY.h_gas;
  const barW = cfg.barWidth ?? DEFAULT_CHART_GEOMETRY.bar_w;
  const gapPx = cfg.gapPx ?? DEFAULT_CHART_GEOMETRY.gap_px;

  const halfElec = Math.floor(hElec / 2);
  const elecMax = niceCeiling(maxElec);
  const gasMax = niceCeiling(maxGas);

  const chart: ChartConfig = {
    w: chartW,
    h_elec: hElec,
    h_gas: hGas,
    bar_w: barW,
    gap_px: gapPx,
    elec_max: elecMax,
    elec_unit: "kWh",
    gas_max: gasMax,
    gas_unit: "m³",
  };

  const hours: HourBucket[] = [];
  let coverageHours = 0;

  for (let i = 0; i < WINDOW_HOURS; i++) {
    const state = states[i] as HourState;
    const label = labels[i] as string;
    if (state === "gap" || state === "empty") {
      hours.push({
        label,
        state,
        in: null,
        out: null,
        gas: null,
        h_in: 0,
        h_out: 0,
        h_gas: 0,
      });
    } else {
      coverageHours += 1;
      const sums = bucketSums[i] as Record<AggChannel, number>;
      const inVal = round3(sums.in);
      const outVal = round3(sums.out);
      const gasVal = round3(sums.gas);
      hours.push({
        label,
        state,
        in: inVal,
        out: outVal,
        gas: gasVal,
        h_in: clampInt((inVal / elecMax) * halfElec, 0, halfElec),
        h_out: clampInt((outVal / elecMax) * halfElec, 0, halfElec),
        h_gas: clampInt((gasVal / gasMax) * hGas, 0, hGas),
      });
    }
  }

  // Daily totals.
  const todayIn = round3(todayRaw.in);
  const todayOut = round3(todayRaw.out);
  const today: DailyTotal = {
    in: todayIn,
    out: todayOut,
    net: round3(todayIn - todayOut),
    gas: round3(todayRaw.gas),
    complete: false,
  };

  const yestIn = round3(yesterdayRaw.in);
  const yestOut = round3(yesterdayRaw.out);
  const yesterdayComplete =
    sorted.length > 0 && !yesterdayHasGap && allChannelsCoverYesterday;

  const yesterday: DailyTotal = {
    in: yestIn,
    out: yestOut,
    net: round3(yestIn - yestOut),
    gas: round3(yesterdayRaw.gas),
    complete: yesterdayComplete,
  };

  // Status & metadata.
  const lastReadingAgeMin =
    latestTs !== null
      ? Math.max(0, Math.floor((nowSec - latestTs) / 60))
      : null;
  const isStale = latestTs !== null && nowSec - latestTs > cfg.staleMin * 60;
  const updatedLabel =
    latestTs !== null ? formatTimeLabel(latestTs, tz) : "--:--";

  const trimmedError =
    typeof lastError === "string" && lastError.trim().length > 0
      ? lastError.trim()
      : null;

  let status: PayloadStatus;
  let error: string | null;

  if (trimmedError !== null) {
    status = "error";
    error = trimmedError;
  } else if (lastReadingAgeMin === null) {
    status = "starting";
    error = null;
  } else if (isStale) {
    status = "stale";
    error = `No readings for ${lastReadingAgeMin}m`;
  } else if (coverageHours < WINDOW_HOURS) {
    status = "starting";
    error = null;
  } else {
    status = "ok";
    error = null;
  }

  return {
    v: 1,
    generated_at: new Date(nowSec * 1000).toISOString(),
    tz,
    status,
    last_reading_age_min: lastReadingAgeMin,
    updated_label: updatedLabel,
    chart,
    hours,
    today,
    yesterday,
    coverage_hours: coverageHours,
    error,
  };
}
