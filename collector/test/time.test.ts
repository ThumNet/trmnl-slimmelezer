import { describe, expect, it } from "bun:test";
import {
  formatHourLabel,
  formatTimeLabel,
  getLocalDayBounds,
} from "../src/time";

function utc(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}

describe("formatHourLabel", () => {
  it("formats UTC hours 00 through 23", () => {
    expect(formatHourLabel(utc("2026-05-15T00:00:00Z"), "UTC")).toBe("00");
    expect(formatHourLabel(utc("2026-05-15T09:30:00Z"), "UTC")).toBe("09");
    expect(formatHourLabel(utc("2026-05-15T23:59:59Z"), "UTC")).toBe("23");
  });

  it("formats Europe/Amsterdam in CET (+1) and CEST (+2)", () => {
    // Winter CET (UTC+1)
    expect(
      formatHourLabel(utc("2026-01-15T23:00:00Z"), "Europe/Amsterdam"),
    ).toBe("00");
    expect(
      formatHourLabel(utc("2026-01-15T12:00:00Z"), "Europe/Amsterdam"),
    ).toBe("13");

    // Summer CEST (UTC+2)
    expect(
      formatHourLabel(utc("2026-05-15T22:00:00Z"), "Europe/Amsterdam"),
    ).toBe("00");
    expect(
      formatHourLabel(utc("2026-05-15T16:42:00Z"), "Europe/Amsterdam"),
    ).toBe("18");
  });

  it("formats negative UTC offset timezones cleanly", () => {
    expect(
      formatHourLabel(utc("2026-01-15T05:00:00Z"), "America/New_York"),
    ).toBe("00");
    expect(
      formatHourLabel(utc("2026-01-15T04:59:00Z"), "America/New_York"),
    ).toBe("23");
  });
});

describe("formatTimeLabel", () => {
  it("formats HH:MM with leading zeros", () => {
    expect(formatTimeLabel(utc("2026-05-15T00:05:00Z"), "UTC")).toBe("00:05");
    expect(
      formatTimeLabel(utc("2026-05-15T16:42:00Z"), "Europe/Amsterdam"),
    ).toBe("18:42");
    expect(
      formatTimeLabel(utc("2026-01-15T22:59:00Z"), "Europe/Amsterdam"),
    ).toBe("23:59");
  });
});

describe("getLocalDayBounds", () => {
  it("computes normal 24h day bounds in UTC and Europe/Amsterdam", () => {
    const utcBounds = getLocalDayBounds(utc("2026-05-15T14:30:00Z"), "UTC");
    expect(utcBounds).toEqual({
      yesterdayStartSec: utc("2026-05-14T00:00:00Z"),
      yesterdayEndSec: utc("2026-05-15T00:00:00Z"),
      todayStartSec: utc("2026-05-15T00:00:00Z"),
      todayEndSec: utc("2026-05-16T00:00:00Z"),
    });

    // CEST (UTC+2): local midnight is 22:00 UTC the previous day
    const amsSummer = getLocalDayBounds(
      utc("2026-05-15T16:42:00Z"),
      "Europe/Amsterdam",
    );
    expect(amsSummer).toEqual({
      yesterdayStartSec: utc("2026-05-13T22:00:00Z"),
      yesterdayEndSec: utc("2026-05-14T22:00:00Z"),
      todayStartSec: utc("2026-05-14T22:00:00Z"),
      todayEndSec: utc("2026-05-15T22:00:00Z"),
    });

    // CET (UTC+1): local midnight is 23:00 UTC the previous day
    const amsWinter = getLocalDayBounds(
      utc("2026-01-15T10:00:00Z"),
      "Europe/Amsterdam",
    );
    expect(amsWinter).toEqual({
      yesterdayStartSec: utc("2026-01-13T23:00:00Z"),
      yesterdayEndSec: utc("2026-01-14T23:00:00Z"),
      todayStartSec: utc("2026-01-14T23:00:00Z"),
      todayEndSec: utc("2026-01-15T23:00:00Z"),
    });
  });

  it("handles Europe/Amsterdam DST spring-forward 23h day (2026-03-29)", () => {
    const springDay = getLocalDayBounds(
      utc("2026-03-29T12:00:00Z"),
      "Europe/Amsterdam",
    );
    expect(springDay).toEqual({
      yesterdayStartSec: utc("2026-03-27T23:00:00Z"),
      yesterdayEndSec: utc("2026-03-28T23:00:00Z"),
      todayStartSec: utc("2026-03-28T23:00:00Z"),
      todayEndSec: utc("2026-03-29T22:00:00Z"),
    });
    expect(springDay.todayEndSec - springDay.todayStartSec).toBe(23 * 3600);
    expect(springDay.yesterdayEndSec - springDay.yesterdayStartSec).toBe(
      24 * 3600,
    );

    const dayAfterSpring = getLocalDayBounds(
      utc("2026-03-30T12:00:00Z"),
      "Europe/Amsterdam",
    );
    expect(
      dayAfterSpring.yesterdayEndSec - dayAfterSpring.yesterdayStartSec,
    ).toBe(23 * 3600);
    expect(dayAfterSpring.todayEndSec - dayAfterSpring.todayStartSec).toBe(
      24 * 3600,
    );
  });

  it("handles Europe/Amsterdam DST fall-back 25h day (2026-10-25)", () => {
    const fallDay = getLocalDayBounds(
      utc("2026-10-25T12:00:00Z"),
      "Europe/Amsterdam",
    );
    expect(fallDay).toEqual({
      yesterdayStartSec: utc("2026-10-23T22:00:00Z"),
      yesterdayEndSec: utc("2026-10-24T22:00:00Z"),
      todayStartSec: utc("2026-10-24T22:00:00Z"),
      todayEndSec: utc("2026-10-25T23:00:00Z"),
    });
    expect(fallDay.todayEndSec - fallDay.todayStartSec).toBe(25 * 3600);
    expect(fallDay.yesterdayEndSec - fallDay.yesterdayStartSec).toBe(24 * 3600);

    const dayAfterFall = getLocalDayBounds(
      utc("2026-10-26T12:00:00Z"),
      "Europe/Amsterdam",
    );
    expect(dayAfterFall.yesterdayEndSec - dayAfterFall.yesterdayStartSec).toBe(
      25 * 3600,
    );
    expect(dayAfterFall.todayEndSec - dayAfterFall.todayStartSec).toBe(
      24 * 3600,
    );
  });

  it("handles year boundary rollover cleanly", () => {
    const newYearsDay = getLocalDayBounds(
      utc("2026-01-01T00:30:00Z"),
      "Europe/Amsterdam",
    );
    expect(newYearsDay).toEqual({
      yesterdayStartSec: utc("2025-12-30T23:00:00Z"),
      yesterdayEndSec: utc("2025-12-31T23:00:00Z"),
      todayStartSec: utc("2025-12-31T23:00:00Z"),
      todayEndSec: utc("2026-01-01T23:00:00Z"),
    });
  });
});
