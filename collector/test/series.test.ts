import { describe, expect, it } from "bun:test";
import type { Reading, SeriesConfig } from "../src/contract";
import { computeSeries, niceCeiling } from "../src/series";

const DEFAULT_CFG: SeriesConfig = {
  maxGapSec: 300,
  staleMin: 10,
};

function utc(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}

/**
 * Generates steady synthetic readings at `stepSec` intervals with linear
 * per-hour rates for electricity in/out and gas.
 */
function makeSteadyReadings(opts: {
  startSec: number;
  endSec: number;
  stepSec?: number;
  inPerHour?: number;
  outPerHour?: number;
  gasPerHour?: number;
}): Reading[] {
  const step = opts.stepSec ?? 60;
  const inPerStep = ((opts.inPerHour ?? 1.2) * step) / 3600;
  const outPerStep = ((opts.outPerHour ?? 0.6) * step) / 3600;
  const gasPerStep = ((opts.gasPerHour ?? 0.3) * step) / 3600;

  const list: Reading[] = [];
  let inT1 = 1000;
  let inT2 = 2000;
  let outT1 = 500;
  let outT2 = 800;
  let gas = 300;

  for (let ts = opts.startSec; ts <= opts.endSec; ts += step) {
    list.push({
      ts,
      e_in_t1: inT1,
      e_in_t2: inT2,
      e_out_t1: outT1,
      e_out_t2: outT2,
      gas,
    });
    inT1 += inPerStep * 0.4;
    inT2 += inPerStep * 0.6;
    outT1 += outPerStep * 0.5;
    outT2 += outPerStep * 0.5;
    gas += gasPerStep;
  }

  return list;
}

describe("niceCeiling", () => {
  it("returns minimum floor of 1 for zero, negative, or non-finite values", () => {
    expect(niceCeiling(0)).toBe(1);
    expect(niceCeiling(-2.5)).toBe(1);
    expect(niceCeiling(Number.NaN)).toBe(1);
    expect(niceCeiling(Number.POSITIVE_INFINITY)).toBe(1);
  });

  it("rounds up to 1, 2, 2.5, 5 × 10^n cleanly", () => {
    expect(niceCeiling(0.08)).toBe(0.1);
    expect(niceCeiling(0.1)).toBe(0.1);
    expect(niceCeiling(0.15)).toBe(0.2);
    expect(niceCeiling(0.21)).toBe(0.25);
    expect(niceCeiling(0.3)).toBe(0.5);
    expect(niceCeiling(0.75)).toBe(1);
    expect(niceCeiling(1)).toBe(1);
    expect(niceCeiling(1.2)).toBe(2);
    expect(niceCeiling(2.3)).toBe(2.5);
    expect(niceCeiling(2.5)).toBe(2.5);
    expect(niceCeiling(3.1)).toBe(5);
    expect(niceCeiling(5)).toBe(5);
    expect(niceCeiling(5.1)).toBe(10);
    expect(niceCeiling(23)).toBe(25);
    expect(niceCeiling(75)).toBe(100);
  });
});

describe("computeSeries", () => {
  it("computes steady 24h operation with complete yesterday and partial current hour", () => {
    // 2026-05-15 18:42 Europe/Amsterdam (CEST, UTC+2) = 16:42 UTC
    const nowSec = utc("2026-05-15T16:42:00Z");
    // Readings from 2026-05-13 21:00 UTC (before yesterday local start 22:00 UTC) up to 16:41 UTC
    const readings = makeSteadyReadings({
      startSec: utc("2026-05-13T21:00:00Z"),
      endSec: utc("2026-05-15T16:41:00Z"),
      stepSec: 60,
      inPerHour: 1.2,
      outPerHour: 0.6,
      gasPerHour: 0.3,
    });

    const payload = computeSeries({
      readings,
      nowSec,
      tz: "Europe/Amsterdam",
      cfg: DEFAULT_CFG,
    });

    expect(payload.v).toBe(1);
    expect(payload.generated_at).toBe("2026-05-15T16:42:00.000Z");
    expect(payload.tz).toBe("Europe/Amsterdam");
    expect(payload.status).toBe("ok");
    expect(payload.last_reading_age_min).toBe(1);
    expect(payload.updated_label).toBe("18:41");
    expect(payload.coverage_hours).toBe(24);
    expect(payload.error).toBeNull();
    expect(payload.hours).toHaveLength(24);

    // First 23 hours should be ok, last hour (current hour) partial
    expect(payload.hours[0]?.label).toBe("19");
    expect(payload.hours[23]?.label).toBe("18");
    for (let i = 0; i < 23; i++) {
      expect(payload.hours[i]?.state).toBe("ok");
      expect(payload.hours[i]?.in).toBe(1.2);
      expect(payload.hours[i]?.out).toBe(0.6);
      expect(payload.hours[i]?.gas).toBe(0.3);
    }
    expect(payload.hours[23]?.state).toBe("partial");
    // 41 steps in current hour (16:00->16:01 .. 16:40->16:41; 15:59->16:00 belongs to 15:00)
    expect(payload.hours[23]?.in).toBe(0.82);
    expect(payload.hours[23]?.out).toBe(0.41);
    expect(payload.hours[23]?.gas).toBe(0.205);

    // Chart scaling: maxElec = 1.2 -> niceCeiling = 2; maxGas = 0.3 -> niceCeiling = 0.5
    expect(payload.chart.elec_max).toBe(2);
    expect(payload.chart.gas_max).toBe(0.5);
    expect(payload.hours[0]?.h_in).toBe(Math.round((1.2 / 2) * 75));
    expect(payload.hours[0]?.h_out).toBe(Math.round((0.6 / 2) * 75));
    expect(payload.hours[0]?.h_gas).toBe(Math.round((0.3 / 0.5) * 90));

    // Yesterday (2026-05-14 00:00..2026-05-15 00:00 CEST = 24h) is complete
    expect(payload.yesterday.complete).toBe(true);
    expect(payload.yesterday.in).toBe(28.8);
    expect(payload.yesterday.out).toBe(14.4);
    expect(payload.yesterday.net).toBe(14.4);
    expect(payload.yesterday.gas).toBe(7.2);

    // Today (in progress) is not complete
    expect(payload.today.complete).toBe(false);
    expect(payload.today.net).toBe(
      Math.round((payload.today.in - payload.today.out) * 1000) / 1000,
    );
  });

  it("defensively handles unsorted readings without mutating caller array", () => {
    const nowSec = utc("2026-05-15T16:30:00Z");
    const ordered = makeSteadyReadings({
      startSec: utc("2026-05-15T13:00:00Z"),
      endSec: utc("2026-05-15T16:30:00Z"),
      stepSec: 60,
    });
    const reversed = [...ordered].reverse();
    const snapshotFirstTs = reversed[0]?.ts;

    const fromOrdered = computeSeries({
      readings: ordered,
      nowSec,
      tz: "UTC",
      cfg: DEFAULT_CFG,
    });
    const fromReversed = computeSeries({
      readings: reversed,
      nowSec,
      tz: "UTC",
      cfg: DEFAULT_CFG,
    });

    expect(fromReversed).toEqual(fromOrdered);
    expect(reversed[0]?.ts).toBe(snapshotFirstTs);
  });

  it("handles empty readings cleanly at startup", () => {
    const nowSec = utc("2026-05-15T16:42:00Z");
    const payload = computeSeries({
      readings: [],
      nowSec,
      tz: "Europe/Amsterdam",
      cfg: DEFAULT_CFG,
    });

    expect(payload.status).toBe("starting");
    expect(payload.coverage_hours).toBe(0);
    expect(payload.last_reading_age_min).toBeNull();
    expect(payload.updated_label).toBe("--:--");
    expect(payload.error).toBeNull();
    expect(payload.chart.elec_max).toBe(1);
    expect(payload.chart.gas_max).toBe(1);
    expect(payload.today).toEqual({
      in: 0,
      out: 0,
      net: 0,
      gas: 0,
      complete: false,
    });
    expect(payload.yesterday).toEqual({
      in: 0,
      out: 0,
      net: 0,
      gas: 0,
      complete: false,
    });
    for (const h of payload.hours) {
      expect(h.state).toBe("empty");
      expect(h.in).toBeNull();
      expect(h.out).toBeNull();
      expect(h.gas).toBeNull();
      expect(h.h_in).toBe(0);
      expect(h.h_out).toBe(0);
      expect(h.h_gas).toBe(0);
    }
  });

  it("marks left empty slots and partial boundary hour during <24h startup", () => {
    const nowSec = utc("2026-05-15T16:42:00Z");
    // Started at 13:20 UTC -> 13:00 hour has 40m coverage (<90% -> partial),
    // 14:00 and 15:00 are ok, 16:00 is partial (current hour).
    const readings = makeSteadyReadings({
      startSec: utc("2026-05-15T13:20:00Z"),
      endSec: utc("2026-05-15T16:42:00Z"),
      stepSec: 60,
    });

    const payload = computeSeries({
      readings,
      nowSec,
      tz: "UTC",
      cfg: DEFAULT_CFG,
    });

    expect(payload.status).toBe("starting");
    expect(payload.coverage_hours).toBe(4);
    expect(payload.yesterday.complete).toBe(false);

    // Buckets 0..19 are empty
    for (let i = 0; i < 20; i++) {
      expect(payload.hours[i]?.state).toBe("empty");
    }
    expect(payload.hours[20]?.state).toBe("partial"); // 13:00 boundary
    expect(payload.hours[21]?.state).toBe("ok"); // 14:00
    expect(payload.hours[22]?.state).toBe("ok"); // 15:00
    expect(payload.hours[23]?.state).toBe("partial"); // 16:00 current
  });

  it("handles a single reading in the current hour as partial", () => {
    const nowSec = utc("2026-05-15T16:10:00Z");
    const payload = computeSeries({
      readings: [
        {
          ts: nowSec,
          e_in_t1: 100,
          e_in_t2: 200,
          e_out_t1: 50,
          e_out_t2: 50,
          gas: 10,
        },
      ],
      nowSec,
      tz: "UTC",
      cfg: DEFAULT_CFG,
    });

    expect(payload.status).toBe("starting");
    expect(payload.coverage_hours).toBe(1);
    expect(payload.hours[23]?.state).toBe("partial");
    expect(payload.hours[23]?.in).toBe(0);
  });

  it("marks 3-hour gap without smearing delta and flags yesterday incomplete", () => {
    const nowSec = utc("2026-05-15T16:30:00Z");
    // Steady readings for 48h, with two gaps:
    // 1) A 3-hour gap today from 10:00 to 13:00 UTC (touches hours 10, 11, 12)
    // 2) A 1-hour gap yesterday from 04:00 to 05:00 UTC
    const allReadings = makeSteadyReadings({
      startSec: utc("2026-05-13T23:00:00Z"),
      endSec: utc("2026-05-15T16:30:00Z"),
      stepSec: 60,
      inPerHour: 1.0,
      outPerHour: 0.0,
      gasPerHour: 0.2,
    });

    const todayGapStart = utc("2026-05-15T10:00:00Z");
    const todayGapEnd = utc("2026-05-15T13:00:00Z");
    const yestGapStart = utc("2026-05-14T04:00:00Z");
    const yestGapEnd = utc("2026-05-14T05:00:00Z");

    const withGaps = allReadings.filter(
      (r) =>
        !(r.ts > todayGapStart && r.ts < todayGapEnd) &&
        !(r.ts > yestGapStart && r.ts < yestGapEnd),
    );

    const payload = computeSeries({
      readings: withGaps,
      nowSec,
      tz: "UTC",
      cfg: DEFAULT_CFG,
    });

    // Window is 2026-05-14 17:00..2026-05-15 16:00 UTC
    // Hour 10:00 UTC is index 17, 11:00 is 18, 12:00 is 19, 13:00 is 20
    expect(payload.hours[17]?.label).toBe("10");
    expect(payload.hours[17]?.state).toBe("gap");
    expect(payload.hours[17]?.in).toBeNull();
    expect(payload.hours[17]?.h_in).toBe(0);

    expect(payload.hours[18]?.label).toBe("11");
    expect(payload.hours[18]?.state).toBe("gap");
    expect(payload.hours[18]?.in).toBeNull();

    expect(payload.hours[19]?.label).toBe("12");
    expect(payload.hours[19]?.state).toBe("gap");
    expect(payload.hours[19]?.in).toBeNull();

    // Recovery hour 13:00 UTC must NOT contain the 3.0 kWh from the gap!
    expect(payload.hours[20]?.label).toBe("13");
    expect(payload.hours[20]?.state).toBe("ok");
    // 59 deltas (13:00->13:01 .. 13:58->13:59), ~0.983 kWh, definitely not ~4 kWh
    expect(payload.hours[20]?.in).toBeLessThan(1.05);
    expect(payload.hours[20]?.in).toBeGreaterThan(0.95);

    // Coverage excludes the 3 gap hours -> 21 -> status is starting
    expect(payload.coverage_hours).toBe(21);
    expect(payload.status).toBe("starting");

    // Yesterday had a gap -> complete must be false
    expect(payload.yesterday.complete).toBe(false);
  });

  it("re-baselines on counter decrease/reset and never produces negative deltas", () => {
    const nowSec = utc("2026-05-15T15:30:00Z");
    const readings: Reading[] = [
      {
        ts: utc("2026-05-15T15:00:00Z"),
        e_in_t1: 500,
        e_in_t2: 500,
        e_out_t1: 100,
        e_out_t2: 100,
        gas: 50,
      },
      {
        ts: utc("2026-05-15T15:01:00Z"),
        e_in_t1: 500.5,
        e_in_t2: 500.5,
        e_out_t1: 100.2,
        e_out_t2: 100.2,
        gas: 50.1,
      },
      // Counter reset on all channels!
      {
        ts: utc("2026-05-15T15:02:00Z"),
        e_in_t1: 0,
        e_in_t2: 0,
        e_out_t1: 0,
        e_out_t2: 0,
        gas: 0,
      },
      // Normal increments after reset
      {
        ts: utc("2026-05-15T15:03:00Z"),
        e_in_t1: 0.25,
        e_in_t2: 0.25,
        e_out_t1: 0.1,
        e_out_t2: 0.1,
        gas: 0.05,
      },
    ];

    const payload = computeSeries({
      readings,
      nowSec,
      tz: "UTC",
      cfg: DEFAULT_CFG,
    });

    const cur = payload.hours[23];
    expect(cur?.in).toBe(1.5); // 1.0 before reset + 0.5 after reset
    expect(cur?.out).toBe(0.6); // 0.4 before reset + 0.2 after reset
    expect(cur?.gas).toBe(0.15); // 0.1 before reset + 0.05 after reset
    expect(payload.today.in).toBe(1.5);
    expect(payload.today.out).toBe(0.6);
    expect(payload.today.gas).toBe(0.15);
  });

  it("ignores NULL tariff values for that channel without crashing or falsely gapping", () => {
    const nowSec = utc("2026-05-15T15:10:00Z");
    const readings: Reading[] = [
      {
        ts: utc("2026-05-15T15:00:00Z"),
        e_in_t1: 100,
        e_in_t2: 200,
        e_out_t1: 10,
        e_out_t2: 20,
        gas: 5,
      },
      // Transient NULLs on different channels
      {
        ts: utc("2026-05-15T15:01:00Z"),
        e_in_t1: null,
        e_in_t2: 200.5,
        e_out_t1: 10.1,
        e_out_t2: null,
        gas: null,
      },
      {
        ts: utc("2026-05-15T15:02:00Z"),
        e_in_t1: 101,
        e_in_t2: 201,
        e_out_t1: 10.2,
        e_out_t2: 20.3,
        gas: 5.2,
      },
    ];

    const payload = computeSeries({
      readings,
      nowSec,
      tz: "UTC",
      cfg: DEFAULT_CFG,
    });

    const cur = payload.hours[23];
    expect(cur?.state).toBe("partial");
    expect(cur?.in).toBe(2);
    expect(cur?.out).toBe(0.5);
    expect(cur?.gas).toBe(0.2);
  });

  it("handles DSMR4 hourly repeated gas values without marking a gap", () => {
    const nowSec = utc("2026-05-15T16:30:00Z");
    const startSec = utc("2026-05-14T16:00:00Z");
    const readings: Reading[] = [];

    let elec = 1000;
    let gas = 500;
    for (let ts = startSec; ts <= nowSec; ts += 60) {
      // DSMR4 gas counter only steps once per hour on the hour mark
      if (ts > startSec && ts % 3600 === 0) {
        gas += 0.45;
      }
      readings.push({
        ts,
        e_in_t1: elec,
        e_in_t2: 0,
        e_out_t1: 0,
        e_out_t2: 0,
        gas,
      });
      elec += 0.01;
    }

    const payload = computeSeries({
      readings,
      nowSec,
      tz: "UTC",
      cfg: DEFAULT_CFG,
    });

    expect(payload.status).toBe("ok");
    expect(payload.coverage_hours).toBe(24);
    for (let i = 0; i < 23; i++) {
      expect(payload.hours[i]?.state).toBe("ok");
      expect(payload.hours[i]?.gas).toBe(0.45);
    }
    expect(payload.hours[23]?.state).toBe("partial");
    // 16:00:00 tick belongs to the 15:00 hour; 16:00..16:30 hasn't ticked yet
    expect(payload.hours[23]?.gas).toBe(0);
  });

  it("handles Europe/Amsterdam DST spring-forward (23h day, 2026-03-29)", () => {
    // 2026-03-30 06:30 CEST (04:30 UTC): yesterday is the 23h spring-forward day 2026-03-29
    const nowSec = utc("2026-03-30T04:30:00Z");
    const readings = makeSteadyReadings({
      startSec: utc("2026-03-28T22:00:00Z"), // before 2026-03-29 00:00 CET (23:00 UTC)
      endSec: nowSec,
      stepSec: 60,
      inPerHour: 1.0,
      outPerHour: 0.0,
      gasPerHour: 0.5,
    });

    const payload = computeSeries({
      readings,
      nowSec,
      tz: "Europe/Amsterdam",
      cfg: DEFAULT_CFG,
    });

    expect(payload.yesterday.complete).toBe(true);
    // Exactly 23 hours in 2026-03-29!
    expect(payload.yesterday.in).toBe(23);
    expect(payload.yesterday.gas).toBe(11.5);

    // Also check 24h window directly spanning the 01 -> 03 spring-forward jump
    const springNow = utc("2026-03-29T10:30:00Z"); // 12:30 CEST
    const springPayload = computeSeries({
      readings,
      nowSec: springNow,
      tz: "Europe/Amsterdam",
      cfg: DEFAULT_CFG,
    });
    const labels = springPayload.hours.map((h) => h.label);
    expect(labels).toHaveLength(24);
    const idx01 = labels.indexOf("01");
    expect(idx01).toBeGreaterThan(-1);
    expect(labels[idx01 + 1]).toBe("03");
    expect(labels).not.toContain("02");
  });

  it("handles Europe/Amsterdam DST fall-back (25h day, 2026-10-25) with disambiguated labels", () => {
    // 2026-10-26 06:30 CET (05:30 UTC): yesterday is the 25h fall-back day 2026-10-25
    const nowSec = utc("2026-10-26T05:30:00Z");
    const readings = makeSteadyReadings({
      startSec: utc("2026-10-24T21:00:00Z"), // before 2026-10-25 00:00 CEST (22:00 UTC)
      endSec: nowSec,
      stepSec: 60,
      inPerHour: 1.0,
      outPerHour: 0.0,
      gasPerHour: 0.5,
    });

    const payload = computeSeries({
      readings,
      nowSec,
      tz: "Europe/Amsterdam",
      cfg: DEFAULT_CFG,
    });

    expect(payload.yesterday.complete).toBe(true);
    // Exactly 25 hours in 2026-10-25!
    expect(payload.yesterday.in).toBe(25);
    expect(payload.yesterday.gas).toBe(12.5);

    // Check 24h window directly spanning the repeated 02:00 hour
    const fallNow = utc("2026-10-25T10:30:00Z"); // 11:30 CET
    const fallPayload = computeSeries({
      readings,
      nowSec: fallNow,
      tz: "Europe/Amsterdam",
      cfg: DEFAULT_CFG,
    });
    const labels = fallPayload.hours.map((h) => h.label);
    expect(labels).toHaveLength(24);
    const idx02a = labels.indexOf("02a");
    expect(idx02a).toBeGreaterThan(-1);
    expect(labels[idx02a - 1]).toBe("01");
    expect(labels[idx02a + 1]).toBe("02b");
    expect(labels[idx02a + 2]).toBe("03");
  });

  it("splits today and yesterday cleanly across local midnight", () => {
    // 2026-05-15 00:05 CEST = 2026-05-14 22:05 UTC (local midnight is 22:00 UTC)
    const nowSec = utc("2026-05-14T22:05:00Z");
    const readings: Reading[] = [
      {
        ts: utc("2026-05-14T21:58:00Z"),
        e_in_t1: 100,
        e_in_t2: 0,
        e_out_t1: 0,
        e_out_t2: 0,
        gas: 10,
      },
      // 23:59 local -> yesterday
      {
        ts: utc("2026-05-14T21:59:00Z"),
        e_in_t1: 101.5,
        e_in_t2: 0,
        e_out_t1: 0,
        e_out_t2: 0,
        gas: 10.2,
      },
      // 23:59 -> 00:00 local -> attributed to yesterday (last second 23:59:59)
      {
        ts: utc("2026-05-14T22:00:00Z"),
        e_in_t1: 102.0,
        e_in_t2: 0,
        e_out_t1: 0,
        e_out_t2: 0,
        gas: 10.3,
      },
      // 00:00 -> 00:05 local -> today
      {
        ts: utc("2026-05-14T22:05:00Z"),
        e_in_t1: 102.4,
        e_in_t2: 0,
        e_out_t1: 0,
        e_out_t2: 0,
        gas: 10.3,
      },
    ];

    const payload = computeSeries({
      readings,
      nowSec,
      tz: "Europe/Amsterdam",
      cfg: DEFAULT_CFG,
    });

    expect(payload.yesterday.in).toBe(2);
    expect(payload.yesterday.gas).toBe(0.3);
    expect(payload.today.in).toBe(0.4);
    expect(payload.today.gas).toBe(0);
  });

  it("supports custom chart geometry overrides and clamps bar heights to integer bounds", () => {
    const nowSec = utc("2026-05-15T16:30:00Z");
    const readings = makeSteadyReadings({
      startSec: utc("2026-05-14T16:00:00Z"),
      endSec: nowSec,
      stepSec: 60,
      inPerHour: 2.5,
      outPerHour: 2.5,
      gasPerHour: 1.0,
    });

    const payload = computeSeries({
      readings,
      nowSec,
      tz: "UTC",
      cfg: {
        maxGapSec: 300,
        staleMin: 10,
        chartWidth: 600,
        elecHeight: 101, // halfElec = 50
        gasHeight: 80,
        barWidth: 20,
        gapPx: 2,
      },
    });

    expect(payload.chart).toEqual({
      w: 600,
      h_elec: 101,
      h_gas: 80,
      bar_w: 20,
      gap_px: 2,
      elec_max: 2.5,
      elec_unit: "kWh",
      gas_max: 1,
      gas_unit: "m³",
    });

    for (const h of payload.hours) {
      expect(Number.isInteger(h.h_in)).toBe(true);
      expect(Number.isInteger(h.h_out)).toBe(true);
      expect(Number.isInteger(h.h_gas)).toBe(true);
      expect(h.h_in).toBeGreaterThanOrEqual(0);
      expect(h.h_in).toBeLessThanOrEqual(50);
      expect(h.h_out).toBeGreaterThanOrEqual(0);
      expect(h.h_out).toBeLessThanOrEqual(50);
      expect(h.h_gas).toBeGreaterThanOrEqual(0);
      expect(h.h_gas).toBeLessThanOrEqual(80);
    }
    expect(payload.hours[0]?.h_in).toBe(50);
    expect(payload.hours[0]?.h_out).toBe(50);
    expect(payload.hours[0]?.h_gas).toBe(80);
  });

  it("transitions to stale when last reading exceeds staleMin", () => {
    const nowSec = utc("2026-05-15T16:45:00Z");
    const readings = makeSteadyReadings({
      startSec: utc("2026-05-14T16:00:00Z"),
      endSec: utc("2026-05-15T16:20:00Z"), // 25 min old > staleMin (10)
      stepSec: 60,
    });

    const payload = computeSeries({
      readings,
      nowSec,
      tz: "UTC",
      cfg: DEFAULT_CFG,
    });

    expect(payload.status).toBe("stale");
    expect(payload.last_reading_age_min).toBe(25);
    expect(payload.error).toBe("No readings for 25m");
  });

  it("prioritizes error status when lastError is non-empty while preserving computed data", () => {
    const nowSec = utc("2026-05-15T16:42:00Z");
    const readings = makeSteadyReadings({
      startSec: utc("2026-05-14T16:00:00Z"),
      endSec: utc("2026-05-15T16:41:00Z"),
      stepSec: 60,
    });

    const errPayload = computeSeries({
      readings,
      nowSec,
      tz: "UTC",
      cfg: DEFAULT_CFG,
      lastError: "  HTTP 502 from SlimmeLezer  ",
    });

    expect(errPayload.status).toBe("error");
    expect(errPayload.error).toBe("HTTP 502 from SlimmeLezer");
    expect(errPayload.coverage_hours).toBe(24);
    expect(errPayload.hours[0]?.in).toBe(1.2);

    // Whitespace-only lastError is treated as no error
    const okPayload = computeSeries({
      readings,
      nowSec,
      tz: "UTC",
      cfg: DEFAULT_CFG,
      lastError: "   ",
    });
    expect(okPayload.status).toBe("ok");
    expect(okPayload.error).toBeNull();
  });

  it("marks affected hours as gap and yesterday incomplete when a gas or tariff channel is permanently NULL", () => {
    const nowSec = utc("2026-05-15T16:42:00Z");
    const baseReadings = makeSteadyReadings({
      startSec: utc("2026-05-13T21:00:00Z"),
      endSec: utc("2026-05-15T16:41:00Z"),
      stepSec: 60,
    });

    // Permanently NULL gas channel
    const noGasReadings = baseReadings.map((r) => ({ ...r, gas: null }));
    const noGasPayload = computeSeries({
      readings: noGasReadings,
      nowSec,
      tz: "Europe/Amsterdam",
      cfg: DEFAULT_CFG,
    });

    expect(noGasPayload.yesterday.complete).toBe(false);
    expect(noGasPayload.coverage_hours).toBe(0);
    for (const h of noGasPayload.hours) {
      expect(h.state).toBe("gap");
      expect(h.in).toBeNull();
      expect(h.out).toBeNull();
      expect(h.gas).toBeNull();
    }

    // Permanently NULL single tariff channel (e_in_t2)
    const noT2Readings = baseReadings.map((r) => ({ ...r, e_in_t2: null }));
    const noT2Payload = computeSeries({
      readings: noT2Readings,
      nowSec,
      tz: "Europe/Amsterdam",
      cfg: DEFAULT_CFG,
    });

    expect(noT2Payload.yesterday.complete).toBe(false);
    expect(noT2Payload.coverage_hours).toBe(0);
    for (const h of noT2Payload.hours) {
      expect(h.state).toBe("gap");
    }
  });

  it("detects a single-tariff reset even when the other tariff increases by more", () => {
    const nowSec = utc("2026-05-15T15:10:00Z");
    const readings: Reading[] = [
      {
        ts: utc("2026-05-15T15:00:00Z"),
        e_in_t1: 10,
        e_in_t2: 100,
        e_out_t1: 5,
        e_out_t2: 20,
        gas: 50,
      },
      // e_in_t1 resets 10 -> 0 (-10), while e_in_t2 increases 100 -> 115 (+15).
      // Naive summed reset detection would compute (0+115)-(10+100) = +5 (bogus!).
      // Per-tariff reset detection re-baselines e_in_t1 (0) and keeps e_in_t2 (+15).
      {
        ts: utc("2026-05-15T15:01:00Z"),
        e_in_t1: 0,
        e_in_t2: 115,
        e_out_t1: 0,
        e_out_t2: 28,
        gas: 50.1,
      },
      // Normal increments afterwards: +0.5 on t1, +0.2 on t2 -> +0.7
      {
        ts: utc("2026-05-15T15:02:00Z"),
        e_in_t1: 0.5,
        e_in_t2: 115.2,
        e_out_t1: 0.3,
        e_out_t2: 28.1,
        gas: 50.2,
      },
    ];

    const payload = computeSeries({
      readings,
      nowSec,
      tz: "UTC",
      cfg: DEFAULT_CFG,
    });

    const cur = payload.hours[23];
    expect(cur?.in).toBe(15.7); // 0 (t1 reset) + 15 (t2) + 0.5 + 0.2
    expect(cur?.out).toBe(8.4); // 0 (t1 reset) + 8 (t2) + 0.3 + 0.1
    expect(cur?.gas).toBe(0.2);
    expect(payload.today.in).toBe(15.7);
    expect(payload.today.out).toBe(8.4);
  });

  it("attributes a sample landing at exact local midnight 00:00:00 to yesterday 23:00 rather than today 00:00", () => {
    // 2026-05-15 00:05 Europe/Amsterdam (CEST, UTC+2) = 2026-05-14 22:05 UTC
    // Local midnight is 2026-05-14T22:00:00Z.
    const nowSec = utc("2026-05-14T22:05:00Z");
    const readings: Reading[] = [
      {
        ts: utc("2026-05-14T21:59:00Z"), // 23:59 local (yesterday)
        e_in_t1: 100,
        e_in_t2: 0,
        e_out_t1: 0,
        e_out_t2: 0,
        gas: 10,
      },
      {
        ts: utc("2026-05-14T22:00:00Z"), // exact 00:00:00 local midnight
        e_in_t1: 101.25,
        e_in_t2: 0,
        e_out_t1: 0,
        e_out_t2: 0,
        gas: 10.5,
      },
    ];

    const payload = computeSeries({
      readings,
      nowSec,
      tz: "Europe/Amsterdam",
      cfg: DEFAULT_CFG,
    });

    // Hour 22 is "23" (yesterday 23:00 local), hour 23 is "00" (today 00:00 local).
    expect(payload.hours[22]?.label).toBe("23");
    expect(payload.hours[22]?.in).toBe(1.25);
    expect(payload.hours[22]?.gas).toBe(0.5);

    expect(payload.hours[23]?.label).toBe("00");
    expect(payload.hours[23]?.in).toBe(0);
    expect(payload.hours[23]?.gas).toBe(0);

    expect(payload.yesterday.in).toBe(1.25);
    expect(payload.yesterday.gas).toBe(0.5);
    expect(payload.today.in).toBe(0);
    expect(payload.today.gas).toBe(0);
  });

  it("marks hour as gap when a channel has only one valid sample and then NULLs while other channels report", () => {
    const nowSec = utc("2026-05-15T10:05:00Z");
    const readings: Reading[] = [];
    for (let m = 0; m <= 5; m++) {
      readings.push({
        ts: utc(`2026-05-15T10:0${m}:00Z`),
        e_in_t1: 100 + m * 0.1,
        e_in_t2: 200 + m * 0.1,
        e_out_t1: 50,
        e_out_t2: 50,
        gas: m === 0 ? 10 : null,
      });
    }

    const payload = computeSeries({
      readings,
      nowSec,
      tz: "UTC",
      cfg: DEFAULT_CFG, // maxGapSec: 300 (10:05 - 10:00 === 300s)
    });

    const hour10 = payload.hours[23];
    expect(hour10?.label).toBe("10");
    expect(hour10?.state).toBe("gap");
    expect(hour10?.in).toBeNull();
    expect(hour10?.out).toBeNull();
    expect(hour10?.gas).toBeNull();
  });

  it("transitions to stale at exact staleMin * 60 + 1 seconds even when floored minutes equal staleMin", () => {
    const lastTs = utc("2026-05-15T16:20:00Z");
    const readings = makeSteadyReadings({
      startSec: utc("2026-05-14T16:00:00Z"),
      endSec: lastTs,
      stepSec: 60,
    });

    // At exactly 600s (10m 00s), still not stale (matches /health ok: true)
    const atBoundary = computeSeries({
      readings,
      nowSec: lastTs + 600,
      tz: "UTC",
      cfg: DEFAULT_CFG,
    });
    expect(atBoundary.status).toBe("ok");
    expect(atBoundary.last_reading_age_min).toBe(10);

    // At 601s (10m 01s), Math.floor(601 / 60) === 10, but must be stale
    const pastBoundary = computeSeries({
      readings,
      nowSec: lastTs + 601,
      tz: "UTC",
      cfg: DEFAULT_CFG,
    });
    expect(pastBoundary.status).toBe("stale");
    expect(pastBoundary.last_reading_age_min).toBe(10);
    expect(pastBoundary.error).toBe("No readings for 10m");
  });
});
