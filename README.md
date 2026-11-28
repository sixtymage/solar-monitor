# Solar Monitor

Local monitoring for a three-phase Deye hybrid installation (three SUN-8K-SG01LP1 single-phase
inverters, one per phase, sharing one battery bank). It reads each inverter through its Solarman
LSW-3 Wi-Fi logger on the LAN, stores everything in TimescaleDB and shows a small web page. It needs
no Solarman cloud and no internet.

**Read-only.** Only Modbus function 0x03 (read holding registers) is ever sent. The logger's port
8899 also accepts writes, with no authentication, so keep it that way unless writes are designed
deliberately.

```
3 × LSW-3 logger (TCP 8899, SolarmanV5)
        │  every 10 s, aligned to the wall clock
   poller (C#)  ──►  TimescaleDB  ◄──  web (ASP.NET Core + static page)  ──►  browser :8090
```

| Part | What | Where |
|---|---|---|
| `src/SolarMonitor.Core` | SolarmanV5 client; Deye register map and decoder | |
| `src/SolarMonitor.Poller` | Worker: polls each inverter, writes readings, keeps settings snapshots | image `solar-monitor-poller` |
| `src/SolarMonitor.Api` | `/api/live`, `/api/history`, `/api/daily`, and the pages in `wwwroot`: *Now* (`index.html`), *History* and *Balance* | image `solar-monitor-web` |
| `src/SolarMonitor.Probe` | Console tool: decoded reading, or a raw register dump | |
| `docker/` | Compose for the NAS, plus a build override for local development | |
| `docs/` | `architecture.md`, `register-map.md` (the evidence for every register) | |

## What gets stored

- **`reading`**: one row per inverter per tick. Decoded columns (PV, grid, load, battery, temperatures,
  daily and lifetime energy counters) **plus the raw registers 59–199**, so a decoding mistake can
  be fixed retrospectively. It's a hypertable with 7-day chunks, compressed after 7 days.
- **`settings_snapshot`**: registers 200–280 (battery limits, time-of-use schedule), read hourly
  and stored only when something changed. That gives a history of who changed what, and when.
- **`inverter`**: keyed by the **inverter's** serial (registers 3–7), not by IP or logger. Loggers
  get replaced.
- **`poll_error`**: every failed poll, to judge logger reliability.

Conventions: grid **+ import / − export**; battery **+ discharge / − charge**. Battery power is
per inverter (each one's DC flow into the shared bank), so **sum it** across inverters. Battery
voltage and state of charge are bus-wide, so **don't**.

At 10 s, three inverters write about 26 k rows a day: roughly 20 MB a day before compression.

## History and Balance pages

Both are in the page header and take a date range: presets (today, yesterday, 7 or 30 days, this
month, this year) or your own dates, up to a year. The range is in the URL, so a view can be
bookmarked, and the two pages open on each other's range. Shared code is in `wwwroot/common.js`.

- **History** (`history.html`): the *Now* page for any range. The period's totals; a chart; the
  figures per inverter, and per day (per month beyond 62 days) with a CSV download. One day is
  *Now*'s line chart of power (2-minute averages) with battery % in its own strip beneath. Longer
  ranges are bars of energy, a group per day (per month beyond 62 days), keeping the line chart's
  signs: solar, house use, bought and discharged above the line, sold and charged below. The legend
  toggles series; *Lines* switches back to power curves. The inverter buttons narrow the totals,
  chart and per-day figures to any combination (A + C, say): from *All inverters* a click picks
  that one, then clicks add or remove; the names in the per-inverter table do the same. The choice
  is in the URL (`inverters=…|…`).
- **Balance** (`balance.html`): how the phases compare, for talking about rebalancing the DB. Each
  phase's share of house use, solar, grid bought and sold, and battery charged and discharged; the
  chosen quantity per day stacked by inverter; an average day per inverter (15-minute slots, hourly
  beyond 93 days); and the period's figures per inverter.

On Balance the inverters carry the colour, so it uses its own three (`--inv1..3`): the first three
categorical slots of the dataviz palette, validated together for colour-vision deficiency on these
light and dark surfaces. History keeps *Now*'s series colours.

A lighter bar, or a `*` in a table, marks a part-recorded day: today so far, a gap in the logging,
or an inverter missing.

## API

All JSON, read-only, no authentication (LAN only). Dates and days are **local**: the web
container's `TZ` from `.env`. Examples are in `src/SolarMonitor.Api/SolarMonitor.Api.http`.

| Endpoint | What |
|---|---|
| `GET /api/live` | Latest reading per inverter (last 15 minutes) and whole-house totals, including today's energy |
| `GET /api/history` | Power series for charts, columnar for uPlot: `t` (Unix seconds), `pv`, `load`, `grid`, `battery` (W) and `soc` (%), the whole house. Each inverter's average per bucket, summed; `soc` is the max, since it's bus-wide |
| `GET /api/daily` | Energy per inverter per local day, kWh, from the inverters' own lifetime counters |

**`/api/history`** parameters:

- `hours` (default 24): the last *n* hours. Or `from` and `to`: local dates, both inclusive as in
  `/api/daily` (`from=2026-11-22&to=2026-11-22` is that one day), or ISO 8601 dates and times, with
  `to` then exclusive. `to` defaults to now. At most 366 days.
- `bucketSeconds` (default 120, 10–86 400). Buckets start at local midnight on the first day, so
  hourly and daily buckets follow the house's clock. It's raised for long ranges to keep the series
  under 20 000 points; the response's `bucketSeconds` is the one used.
- `perInverter=true` adds `inverters`: each one's `name`, `serial`, `pv`, `load`, `grid` and
  `battery`, aligned to the same `t`. Every known inverter is there, all `null` if it has no data
  in the range.

Series hold `null` where a bucket has no data.

**`/api/daily`** parameters: `from` and `to`, local dates, both inclusive. The default is the last
7 days, today included; at most 366. Each day has, per inverter, `pv`, `load`, `gridBuy`,
`gridSell`, `batteryCharge`, `batteryDischarge`, `socMin` and `socMax`, plus `readings`,
`firstReading` and `lastReading` so a partial day shows. A `total` sums the inverters.

- A day's energy is its last counter value minus the previous day's last, so nothing is lost
  between readings. Energy during a gap in the logging lands on the day the readings resume.
- Grid figures are **per phase**. The `total`'s `gridBuy` and `gridSell` are the sums of each
  phase's, so they're larger than a meter that nets the phases would show.
- A figure is `null` when it can't be known: a counter that went backwards, or (in `total`) an
  inverter with no readings that day.

## Run it on the NAS

Images are built by GitHub Actions on every push to `main` and published to GHCR
(`ghcr.io/sixtymage/solar-monitor-poller`, `…-web`, tags `latest` and `sha-<commit>`).

1. On the NAS, make a folder, e.g. `/volume1/docker/solar-monitor`. Put `docker/docker-compose.yml`
   there, and a `.env` made from `.env.example`.
2. From an administrator SSH session:

   ```bash
   cd /volume1/docker/solar-monitor
   sudo docker-compose pull
   sudo docker-compose up -d
   sudo docker-compose logs -f poller      # expect "inverter … is id …", then quiet
   ```

   DSM 7.1's Docker package doesn't always put `docker-compose` on the `PATH`. Try
   `/usr/local/bin/docker-compose`, or `/var/packages/Docker/target/usr/bin/docker-compose`.
3. Open `http://<nas>:8090/`.

To update: `sudo docker-compose pull && sudo docker-compose up -d`. To pin a build, set
`TAG=sha-<commit>` in `.env`.

If `pull` says *unauthorized*, the GHCR packages are private: GitHub → Packages →
`solar-monitor-poller` / `-web` → Package settings → Change visibility → Public.

## Develop locally

```bash
# Database only (TimescaleDB on localhost:5433):
docker compose --env-file .env -f docker/docker-compose.yml up -d timescaledb

# Whole stack, built from source:
docker compose --env-file .env -f docker/docker-compose.yml -f docker/docker-compose.build.yml up -d --build

# One-off reads:
dotnet run --project src/SolarMonitor.Probe -- <logger-ip> <logger-serial>           # decoded JSON
dotnet run --project src/SolarMonitor.Probe -- <logger-ip> <logger-serial> 200 81    # raw registers

dotnet test
```

The poller and API take their configuration from the usual .NET sources. Compose maps `.env` onto
`ConnectionStrings__SolarMonitor` and `Inverters__<n>__Host`, `__LoggerSerial`, `__Name` and
`__InverterSerial`.

> **TLS-scanning antivirus** (e.g. Norton Web/Mail Shield) breaks `dotnet restore` *inside*
> `docker build`. The container doesn't trust the antivirus's root CA. Either turn the scanning
> off while building, or run the poller and API on the host with `dotnet run` against the
> containerised database. CI and the NAS aren't affected.

## Not yet

No authentication (LAN only, by design for v1); no alerting; no retention
policy (compression makes years affordable). See `docs/architecture.md` for where it could go.
