---
outcome: >-
  Build a self-hosted TRMNL BYOS (usetrmnl/kuroshiro) plugin and companion
  TypeScript/SQLite Docker collector that reads directly from a local-network
  SlimmeLezer (ESPHome HTTP API) and renders last-24h hourly electricity
  consumption, solar/return delivery, gas usage, and daily totals on an 800×480
  e-ink screen.
scope:
  - collector/package.json
  - collector/tsconfig.json
  - collector/biome.json
  - collector/Dockerfile
  - collector/.dockerignore
  - collector/src/contract.ts
  - collector/src/series.ts
  - collector/src/time.ts
  - collector/src/config.ts
  - collector/src/db.ts
  - collector/src/slimmelezer.ts
  - collector/src/poller.ts
  - collector/src/server.ts
  - collector/src/main.ts
  - collector/test/series.test.ts
  - collector/test/time.test.ts
  - collector/test/db.test.ts
  - collector/test/slimmelezer.test.ts
  - collector/test/server.test.ts
  - collector/test/fixtures/
  - .trmnlp.yml
  - src/settings.yml
  - src/full.liquid
  - fixtures/ok.json
  - fixtures/starting.json
  - fixtures/gaps.json
  - fixtures/stale.json
  - fixtures/dst.json
  - docker-compose.yml
  - README.md
acceptance:
  - "Phase 0: `bun install`, `bun run typecheck`, and `bun run lint` succeed in `collector/`."
  - "Phase 1A: `bun test test/series.test.ts test/time.test.ts` passes with 100% branch coverage on `collector/src/series.ts` (covering steady 24h, startup <24h, 3h gap, counter reset, NULL tariff, DSMR4 gas steps, Europe/Amsterdam DST spring-forward 23h & fall-back 25h, midnight rollover, nice Y-axis scaling)."
  - "Phase 1B: `bun test test/db.test.ts test/slimmelezer.test.ts test/server.test.ts` passes and `docker build collector` succeeds with image size <150 MB."
  - "Phase 1C: All 5 plugin fixtures (`ok`, `starting`, `gaps`, `stale`, `dst`) render cleanly in `trmnlp` at 800×480 with 1-bit e-ink legibility; verify Kuroshiro poll variable prefix and `<svg>` survival in Liquid renderer (fall back to positioned `<div>` bars if stripped)."
  - "Phase 2: `docker compose` smoke test with fake SlimmeLezer profile returns valid `/api/trmnl` JSON that renders cleanly in `trmnlp`."
source:
  playbook: discovery
  run_id: run_5037afbd8f75
---

## Summary

- Build a self-hosted TypeScript/Bun + SQLite Docker collector (`collector/`) that polls a local-network SlimmeLezer over ESPHome's built-in HTTP API and serves a pre-computed 24-hour energy summary at `GET /api/trmnl`.
- Build a 1-bit e-ink-safe TRMNL BYOS (`usetrmnl/kuroshiro`) Liquid plugin at the repo root (`.trmnlp.yml`, `src/`, `fixtures/`)—enabling direct **Add a Plugin → GitHub** import in `usetrmnl/kuroshiro`—rendering hourly electricity consumption, solar/return delivery, gas usage, and today/yesterday totals at 800×480.
- Isolate pure time-series computation (`series.ts`, `time.ts`) from I/O and HTTP so Phase 1 splits cleanly into three parallel tracks (Pure Computation, I/O + Docker, and TRMNL Plugin) after a thin contract scaffold.
- Keep v1 focused on Kuroshiro's Poll Data Source (`full` layout only); webhook push, live power (W), and non-`full` layouts are explicitly out of scope.

## Why a Companion Collector

- SlimmeLezer exposes only live cumulative smart-meter counters via ESPHome's built-in `web_server` on port 80 and retains no on-device history.
- Kuroshiro stores only the latest polled or webhook payload per plugin, so it cannot accumulate historical readings or compute hourly deltas itself.
- A lightweight local collector bridges this gap—matching established TRMNL self-hosted patterns such as `trmnl-plugin-evcc`, `ha2trmnl`, and `trmnl-oura`.

## Key Architecture Decisions

### Runtime & Tooling
- **Bun 1.x** with built-in `bun:sqlite` and `bun test`, packaged on `oven/bun:1-alpine` (<150 MB image).
- Isolate all SQLite access in `collector/src/db.ts`.
- Enforce static checks with `tsc --noEmit` (`typecheck`) and `biome` (`lint`).

### Charting & 1-Bit E-Ink Rendering
- The collector pre-scales integer bar heights (`h_in`, `h_out`, `h_gas`) and per-hour `state` (`ok | partial | gap | empty`) so the Liquid template stays dumb and deterministic.
- `src/full.liquid` renders inline `<svg>` `<rect>` elements with `shape-rendering="crispEdges"` and 1-bit-safe styling:
  - Solid black bars above the axis for electricity consumed.
  - Outlined white bars mirrored below the axis for solar/returned electricity.
  - Dashed tick + `×` marker for `gap` hours.
  - Dotted outline for the `partial` current hour.
- If Kuroshiro's Liquid renderer strips `<svg>`, fall back to positioned `<div>` bars using the same pre-scaled heights without changing the API contract.

### Data Model & Pure Computation
- **SQLite schema:**
  - `reading(ts, e_in_t1, e_in_t2, e_out_t1, e_out_t2, gas)` with 35-day retention.
  - `meta(k, v)` for collector metadata/state.
- **Pure computation (`computeSeries(readings, now, tz, cfg)`):**
  - Sums T1 + T2 tariffs (gracefully handling `NULL` tariffs).
  - Detects sampling gaps when `b.ts - a.ts > maxGapSec` (default `300`s), marking touched UTC hours as `gap` without smearing deltas across missing intervals.
  - Re-baselines on counter resets so deltas are never negative.
  - Aggregates 24 UTC hour buckets rendered in the configured local timezone (`TZ_DISPLAY`).
  - Computes local-day `today` and `yesterday` totals, naturally handling 23-hour spring-forward and 25-hour fall-back DST days (e.g. `Europe/Amsterdam`).
- **Known meter limitation:** Document DSMR4 ~1-hour gas reporting lag in `README.md`.

### API Contract & Kuroshiro Integration
- **Endpoints:**
  - `GET /api/trmnl` returning:
    `v: 1`, `generated_at`, `tz`, `status` (`ok | stale | starting | error`), `last_reading_age_min`, `updated_label`, `chart`, `hours[24]`, `today`, `yesterday`, `coverage_hours`, `error`.
  - `GET /health` returning HTTP `200` (healthy) or `503` (unhealthy/stale).
- **Environment variables:**
  - `SLIMMELEZER_URL` (required)
  - `POLL_SEC=60`
  - `TZ_DISPLAY`
  - `MAX_GAP_SEC=300`
  - `STALE_MIN=10`
  - `DB_PATH=/data/slim.db`
  - Configurable sensor paths: `SENSOR_IN_T1`, `SENSOR_IN_T2`, `SENSOR_OUT_T1`, `SENSOR_OUT_T2`, `SENSOR_GAS` (defaulting to SlimmeLezer's official ESPHome REST paths such as `/sensor/Energy%20Consumed%20Tariff%201`).
- **Kuroshiro integration:** Plugin files live at the repo root (`.trmnlp.yml`, `src/settings.yml`, `src/full.liquid`) so users can import directly via **Add a Plugin → GitHub** in `usetrmnl/kuroshiro`. Configure a Poll Data Source targeting `http://slim-collector:8080/api/trmnl` every 15 minutes.
- **Explicitly out of v1:** Webhook push, live instantaneous power (W), and non-`full` TRMNL layouts (`half_horizontal`, `half_vertical`, `quadrant`).

## Phasing & File-Ownership Split

Designed for parallel fan-out during a subsequent `coding` run:

### Phase 0 — Scaffold & Contract (1 worker)
- **Files owned:**
  - `collector/package.json`
  - `collector/tsconfig.json`
  - `collector/biome.json`
  - `collector/src/contract.ts`
  - `fixtures/ok.json`
- **Gate:** `bun install`, `bun run typecheck`, `bun run lint`.

### Phase 1A — Pure Computation (parallel after Phase 0)
- **Files owned:**
  - `collector/src/series.ts`
  - `collector/src/time.ts`
  - `collector/test/series.test.ts`
  - `collector/test/time.test.ts`
  - `collector/test/fixtures/*`
- **Tests required:** Steady 24h, startup <24h, 3h gap, counter reset, `NULL` tariff, DSMR4 gas steps, `Europe/Amsterdam` DST spring-forward (23h) & fall-back (25h), midnight rollover, nice Y-axis scaling.
- **Gate:** `bun test test/series.test.ts test/time.test.ts` passes with 100% branch coverage on `series.ts`.

### Phase 1B — I/O, HTTP & Docker (parallel after Phase 0)
- **Files owned:**
  - `collector/src/config.ts`
  - `collector/src/db.ts`
  - `collector/src/slimmelezer.ts`
  - `collector/src/poller.ts`
  - `collector/src/server.ts`
  - `collector/src/main.ts`
  - `collector/Dockerfile`
  - `collector/.dockerignore`
  - `collector/test/db.test.ts`
  - `collector/test/slimmelezer.test.ts`
  - `collector/test/server.test.ts`
- **Gate:** `bun test test/db.test.ts test/slimmelezer.test.ts test/server.test.ts` passes and `docker build collector` succeeds with image size <150 MB.

### Phase 1C — TRMNL Plugin (parallel after Phase 0)
- **Files owned:**
  - `.trmnlp.yml`
  - `src/settings.yml`
  - `src/full.liquid`
  - `fixtures/ok.json` (refined if needed alongside Phase 0 contract)
  - `fixtures/starting.json`
  - `fixtures/gaps.json`
  - `fixtures/stale.json`
  - `fixtures/dst.json`
- **Gate:** All 5 fixtures render cleanly in `trmnlp` at 800×480 (1-bit legible); verify Kuroshiro poll variable prefix and `<svg>` survival in the Liquid renderer (fall back to positioned `<div>` bars if stripped).

### Phase 2 — Integration & Docs (1 worker after Phase 1A/1B/1C)
- **Files owned:**
  - `docker-compose.yml` (collector with `/data` volume, `restart: unless-stopped`, healthcheck, plus a test-only fake SlimmeLezer profile)
  - `README.md` (setup, Kuroshiro Poll Data Source instructions, env var reference, DSMR4 gas lag note)
- **Gate:** `docker compose` smoke test returns valid `/api/trmnl` JSON that renders cleanly in `trmnlp`.
