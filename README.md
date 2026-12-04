# TRMNL SlimmeLezer Energy Plugin

Self-hosted [SlimmeLezer](https://www.zuidwijk.com/product/slimmelezer-plus/) (Dutch P1/DSMR smart meter) energy dashboard for **TRMNL** 800×480 e-ink displays (1-bit, 2-bit / 4 grays, and 4-bit grayscale) running on **[Kuroshiro](https://github.com/usetrmnl/kuroshiro)** (or any TRMNL BYOS server).

![TRMNL SlimmeLezer 2-bit preview](docs/preview-2bit.png)

Displays:
- **24-hour Electricity** mirrored bar chart (consumed from grid above the zero line, solar returned to grid below)
- **24-hour Gas** bar chart (`m³`)
- **Today** & **Yesterday** summary cards (`In`, `Out`, `Net`, `Gas`) with completeness indicators
- Explicit **collecting**, **gap**, **stale**, and **error** states
- **Bit-depth–aware rendering:** `src/full.liquid` automatically adapts to `.screen--2bit` / `.screen--4bit` devices (such as the **TRMNL OG 2-bit · 4 grays**) with solid 4-level grayscale shading (`#000`, `#555`, `#aaa`, `#fff`) while preserving pure high-contrast black & white on **1-bit** displays.

## Architecture

```text
┌─────────────────────┐      HTTP :80 (60s)      ┌──────────────────────────┐
│  SlimmeLezer (P1)   │ ◄─────────────────────── │  slim-collector (Bun)    │
│  ESPHome REST API   │  /sensor/energy_...      │  SQLite (WAL, 35d prune) │
└─────────────────────┘                          └────────────┬─────────────┘
                                                              │ GET /api/trmnl
                                                              ▼
┌─────────────────────┐  800×480 1/2/4-bit PNG   ┌──────────────────────────┐
│  TRMNL E-Ink Device │ ◄─────────────────────── │  Kuroshiro (BYOS)        │
└─────────────────────┘                          │  src/full.liquid plugin  │
                                                 └──────────────────────────┘
```

All time-series aggregation, DST handling, gap detection, and bar height pre-scaling run inside `slim-collector`, keeping the Liquid template pure, fast, and deterministic.

## Quick Start

1. Copy the environment template and set your SlimmeLezer address:

   ```bash
   cp env.example .env
   ```

   Edit `.env` and set `SLIMMELEZER_URL` (e.g. `http://192.168.1.50` — a static LAN IP is recommended if `.local` mDNS does not resolve inside Docker).

2. Start the collector:

   ```bash
   docker compose up -d
   ```

3. Verify the endpoints:

   ```bash
   curl http://localhost:8080/health
   curl http://localhost:8080/api/trmnl
   ```

> **Note:** On first boot, the collector displays `COLLECTING N/24h` as hourly buckets fill in over the first 24 hours.

## Deploy with Arcane (GHCR)

Pre-built multi-arch (`linux/amd64`, `linux/arm64`) images are published automatically to GitHub Container Registry. In Arcane (or any Docker Compose host), create a stack with:

```yaml
services:
  slim-collector:
    image: ghcr.io/thumnet/trmnl-slimmelezer:latest
    container_name: slim-collector
    restart: unless-stopped
    ports:
      - "8080:8080"
    volumes:
      - slim_data:/data
    environment:
      SLIMMELEZER_URL: "http://<slimmelezer-lan-ip>"
      TZ_DISPLAY: "Europe/Amsterdam"

volumes:
  slim_data:
```

Replace `<slimmelezer-lan-ip>` with your SlimmeLezer's static LAN IP address, then deploy the stack and verify `http://<docker-host>:8080/health`.

> **Note:** After the first GitHub Actions publish, confirm the GHCR package visibility is set to **Public** in GitHub Packages so Arcane can pull the image without registry credentials.

## Installing in Kuroshiro

### Option A: Add a Plugin → GitHub (recommended)

1. In Kuroshiro, open **Plugins → Add a Plugin → GitHub**.
2. Paste this repository's GitHub URL and import it.
   - Note that Kuroshiro performs a **one-time import** of `src/settings.yml` and `src/full.liquid` (re-import or update the template manually when pulling future template updates).
3. In the imported plugin's **Poll Data Source** settings:
   - **Polling URL:** `http://slim-collector:8080/api/trmnl` (if attached to the same Docker network as Kuroshiro — see the commented `networks` block in `docker-compose.yml`) or `http://<docker-host-ip>:8080/api/trmnl`.
   - **Refresh Interval:** `15` to `60` minutes (15 minutes is preconfigured in `src/settings.yml`).

### Option B: `.zip` upload

Zip the `src/` directory (`settings.yml` and `full.liquid`) and upload it via **Plugins → Add a Plugin → Upload ZIP**, then configure the Poll Data Source URL as above.

### SVG rendering note

`src/full.liquid` renders the bar charts using inline `<svg>` with `shape-rendering="crispEdges"` for sharp 1-bit e-ink edges. If a custom sanitizer in your BYOS setup strips `<svg>` elements, replace the chart blocks with equivalent absolute/flex `<div>` bars using the same pre-scaled `h.h_in`, `h.h_out`, and `h.h_gas` pixel heights from `/api/trmnl`.

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `SLIMMELEZER_URL` | *(required)* | Base HTTP/HTTPS URL of your SlimmeLezer (e.g. `http://192.168.1.50`) |
| `POLL_SEC` | `60` | Polling interval in seconds (min `10`) |
| `TZ_DISPLAY` | `Europe/Amsterdam` | IANA timezone for hour labels and today/yesterday boundaries |
| `MAX_GAP_SEC` | `300` | Max seconds between consecutive readings before flagging a gap (min `60`) |
| `STALE_MIN` | `10` | Minutes without a reading before payload status becomes `stale` (min `1`) |
| `DB_PATH` | `/data/slim.db` | SQLite database path inside the container |
| `PORT` | `8080` | HTTP listen port inside the container |
| `COLLECTOR_PORT` | `8080` | Host port mapped by `docker-compose.yml` |
| `SENSOR_IN_T1` | `/sensor/energy_consumed_tariff_1` | Override path for electricity consumed tariff 1 |
| `SENSOR_IN_T2` | `/sensor/energy_consumed_tariff_2` | Override path for electricity consumed tariff 2 |
| `SENSOR_OUT_T1` | `/sensor/energy_produced_tariff_1` | Override path for electricity returned tariff 1 |
| `SENSOR_OUT_T2` | `/sensor/energy_produced_tariff_2` | Override path for electricity returned tariff 2 |
| `SENSOR_GAS` | `/sensor/gas_consumed` | Override path for gas consumed (`m³`) |

> **Tip:** Newer ESPHome firmware that exposes URL-encoded display names (e.g. `/sensor/Energy%20Consumed%20Tariff%201`) can be supported by overriding the `SENSOR_*` variables above.

## Known Limitations

- **DSMR 4 hourly gas lag (~1h):** DSMR 4 smart meters only update the gas counter once per hour, and the SlimmeLezer ESPHome REST endpoint exposes the cumulative reading without the meter's internal gas timestamp. As a result, gas consumption for a given hour may appear up to ~1 hour later on the chart.

## Development & Testing

### Collector (Bun + TypeScript)

```bash
cd collector
bun test
bun run typecheck
bun run lint
```

### Local Docker smoke test (no physical SlimmeLezer needed)

Start the collector together with the built-in `fake-slimmelezer` stub:

```bash
SLIMMELEZER_URL=http://fake-slimmelezer:8081 docker compose --profile test up --build
```

### Liquid template preview (`trmnlp`)

Preview `src/full.liquid` locally against `fixtures/ok.json` (configured in `.trmnlp.yml`):

```bash
trmnlp serve
```

Additional test fixtures for `starting`, `gaps`, `stale`, and `dst` (25h fall-back day with `02a`/`02b`) live in `fixtures/`.
