# t-subway

X-ray 3D viewer for Tokyo rail station complexes, with trains driven by published
timetables and a user-controlled clock. No rendering libraries — WebGPU and WebGL2 directly.

- **[PLAN.md](PLAN.md)** — what we're building, key decisions, milestones
- **[docs/data-sources.md](docs/data-sources.md)** — data sources, licenses, gotchas
- **[docs/architecture.md](docs/architecture.md)** — modules, formats, renderer, camera, streaming

Status: **M1 complete** — the network view runs. 5600 Toei trains moving over a Kanto
backdrop, driven entirely by published timetables and a clock you control.
Next: M2, the Shinjuku complex x-ray.

## Quick start

```sh
npm install
npm run fetch      # ~350 MB of open data into data/raw/ — see "Data" below
npm run assets     # build assets/*.stn from it (~1.6 MB)
npm run dev        # http://localhost:8080
```

Needs a WebGPU-capable browser; there is no WebGL2 fallback yet.

Drag to orbit, wheel to zoom, right-drag to pan. On touch: one finger orbits, two pinch, pan
and twist. The clock panel scrubs through the service day and picks a date — holidays select
the holiday timetable, so a Tuesday that happens to be 山の日 runs a Sunday service.

`npm run fetch` needs no API key or account. It takes a few minutes on a cold cache and
is fully resumable — already-downloaded files are skipped.

## Scripts

| Script | Does |
| --- | --- |
| `npm run dev` | esbuild dev server on :8080, rebuilds on save |
| `npm run build` | Minified production bundle to `build/` |
| `npm run fetch` | All three fetchers below |
| `npm run fetch:odpt` | Timetables, stations, calendars, live trains |
| `npm run fetch:n02` | Every rail line and station in Japan |
| `npm run fetch:basemap` | Coastline, rivers, lakes for the network view |
| `npm run assets` | Build both `.stn` bundles from `data/raw/` |
| `npm run build:basemap` | Coast/rivers/lakes/all-rail → `assets/basemap.stn` |
| `npm run build:timetable` | Routes + schedules → `assets/timetables.stn` |
| `npm run typecheck` | `tsc` over `src/` and `tools/` separately |
| `npm run lint` / `npm run fix` | gts |
| `npm test` | Node test runner |

## Data

Everything is open data and nothing needs credentials today.

**ODPT** (timetables) is fetched from the public CC BY 4.0 endpoint
`api-public.odpt.org/api/v4`, which currently serves **Toei only** — six railways
including the Oedo and Shinjuku Lines, ~6,500 objects, plus live train positions.
When an approved developer account arrives, more operators appear with no code change:

```sh
ODPT_KEY=... ODPT_BASE=https://api.odpt.org/api/v4 npm run fetch:odpt
```

**KSJ / 国土数値情報** (MLIT) supplies nationwide rail geometry (N02, as GeoJSON — no
shapefile parser needed) plus coastline, rivers and lakes. Requires `unzip` on PATH.

`data/raw/` is gitignored and disposable; re-running `npm run fetch` rebuilds it.
`data/curated/` is hand-authored and committed — see
[docs/data-sources.md §7](docs/data-sources.md).

## Layout

```
src/      browser code (DOM + WebGPU types, no Node types)
  core/     math, ENU projection, service-day clock
  render/   WebGPU renderer + WGSL shaders
  scene/    orbit camera, pointer/touch controls
  transit/  pose(trainId, t) — train positions as a pure function of time
  assets/   .stn container reader + format shared with tools/
tools/    offline pipeline (Node types, no DOM types) — separate tsconfig
test/     unit tests, data-shape guards, and a puppeteer screenshot harness
data/     raw/ fetched & gitignored, curated/ hand-authored & committed
assets/   generated .stn bundles, gitignored
docs/     the design documents listed above
```

`npm run build:timetable` is worth reading the output of: it reports route length per railway,
how far each station had to snap to the track, and any data repairs it applied.

`src/` and `tools/` deliberately do not share a `tsconfig`, so DOM types can never leak
into the pipeline nor Node types into the renderer.

## Working on `tools/`

Scripts run under Node's native TypeScript **type-stripping**, which erases types rather
than compiling them. That rules out any construct emitting runtime code:

- no `enum`, no `namespace`, no parameter properties, no decorators
- relative imports must carry the `.ts` extension

`tsc` accepts all of those happily, so violations only surface when you run the script.

## Attribution

Data from the [Public Transportation Open Data Center](https://www.odpt.org/) (CC BY 4.0),
[国土数値情報 (MLIT)](https://nlftp.mlit.go.jp/ksj/), [Project PLATEAU
(MLIT)](https://www.mlit.go.jp/plateau/), and © OpenStreetMap contributors (ODbL).
Displayed data is not guaranteed accurate; do not use it to plan travel.
