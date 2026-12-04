/**
 * Pure timezone and calendar boundary helpers using standard `Intl.DateTimeFormat`.
 * Zero external dependencies and zero I/O.
 */

export interface LocalDayBounds {
  todayStartSec: number;
  todayEndSec: number;
  yesterdayStartSec: number;
  yesterdayEndSec: number;
}

interface LocalDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const partsFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getPartsFormatter(tz: string): Intl.DateTimeFormat {
  let fmt = partsFormatterCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-GB", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    partsFormatterCache.set(tz, fmt);
  }
  return fmt;
}

function getLocalDateParts(utcSec: number, tz: string): LocalDateParts {
  const parts = getPartsFormatter(tz).formatToParts(new Date(utcSec * 1000));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;

  for (const part of parts) {
    switch (part.type) {
      case "year":
        year = Number(part.value);
        break;
      case "month":
        month = Number(part.value);
        break;
      case "day":
        day = Number(part.value);
        break;
      case "hour":
        hour = Number(part.value);
        break;
      case "minute":
        minute = Number(part.value);
        break;
      case "second":
        second = Number(part.value);
        break;
    }
  }

  return { year, month, day, hour, minute, second };
}

/**
 * Returns the UTC offset in seconds for `tz` at `utcSec`
 * (e.g. `+3600` for CET, `+7200` for CEST, `-18000` for EST).
 */
function getTzOffsetSec(utcSec: number, tz: string): number {
  const wholeSec = Math.floor(utcSec);
  const p = getLocalDateParts(wholeSec, tz);
  const asUtcSec =
    Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) / 1000;
  return asUtcSec - wholeSec;
}

/**
 * Resolves local midnight (`00:00:00`) for the given local calendar date
 * (`year`, `month` 1-12, `day` which may overflow/underflow) in `tz` to exact
 * UTC epoch seconds, handling DST transitions cleanly.
 */
function localMidnightToUtcSec(
  year: number,
  month: number,
  day: number,
  tz: string,
): number {
  const targetUtcGuess = Date.UTC(year, month - 1, day, 0, 0, 0) / 1000;
  const guess1 = targetUtcGuess - getTzOffsetSec(targetUtcGuess, tz);
  const guess2 = targetUtcGuess - getTzOffsetSec(guess1, tz);
  return guess2;
}

/** Formats the local hour of `utcSec` in `tz` as `"00"`..`"23"`. */
export function formatHourLabel(utcSec: number, tz: string): string {
  const { hour } = getLocalDateParts(utcSec, tz);
  return String(hour).padStart(2, "0");
}

/** Formats the local wall-clock time of `utcSec` in `tz` as `"HH:MM"`. */
export function formatTimeLabel(utcSec: number, tz: string): string {
  const { hour, minute } = getLocalDateParts(utcSec, tz);
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

/**
 * Computes exact UTC epoch seconds for local midnight boundaries of `today`
 * and `yesterday` in `tz`. Handles 23h DST spring-forward and 25h DST
 * fall-back days cleanly.
 */
export function getLocalDayBounds(utcSec: number, tz: string): LocalDayBounds {
  const { year, month, day } = getLocalDateParts(utcSec, tz);
  const todayStartSec = localMidnightToUtcSec(year, month, day, tz);
  const todayEndSec = localMidnightToUtcSec(year, month, day + 1, tz);
  const yesterdayStartSec = localMidnightToUtcSec(year, month, day - 1, tz);

  return {
    todayStartSec,
    todayEndSec,
    yesterdayStartSec,
    yesterdayEndSec: todayStartSec,
  };
}
