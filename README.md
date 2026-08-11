# tokyo-trains

X-ray 3D viewer for Tokyo rail station complexes, with trains driven by published
timetables and a user-controlled clock. No rendering libraries — WebGPU and WebGL2 directly.

[Live](https://greggman.github.io/tokyo-trains)

- **[DEVELOPMENT.md](DEVELOPMENT.md)** — Development notes
- **[PLAN.md](PLAN.md)** — what we're building, key decisions, milestones
- **[docs/data-sources.md](docs/data-sources.md)** — data sources, licenses, gotchas
- **[docs/architecture.md](docs/architecture.md)** — modules, formats, renderer, camera, streaming

Status: **M2 complete, plus the full Kanto network.** 147 rail lines across every major operator,
with ~1,900 trains moving at any weekday moment, over a coast/river/lake backdrop. Zooming in
cross-fades to an x-ray of the Shinjuku complex, ten operators deep, from Seibu-Shinjuku at +9 m
down to Oedo at −39 m. Next: M3, trains at platform level.

**Only 6 of the 147 lines run published timetables.** ODPT serves Toei without an API key and
nothing else, so the other 141 run *fabricated* schedules — a plausible regular service, not real
times. They are drawn lighter and thinner and the legend says so.

## Quick start

```sh
npm install
npm run fetch      # ~350 MB of open data into data/raw/ — see "Data" below
npm run assets     # build assets/*.stn from it (~1.6 MB)
npm run dev        # http://localhost:8080
```

Uses WebGPU where it is available and falls back to WebGL2 where it is not — no `navigator.gpu`,
no adapter, or a device request that fails. Both backends draw the same scene; the fallback is
chosen once at startup, because a canvas configured for one graphics API cannot be reconfigured
for another.

**Japanese or rōmaji** for every name on screen — stations, lines and operators together — via the
`日本語` checkbox. The choice is remembered; with none stored it follows the browser's first
preferred language, Japanese for `ja` and `zh` readers and rōmaji for everyone else. Line and
operator names in English come from OSM `name:en` where it has them and from
[data/curated/names-en.json](data/curated/names-en.json) where it does not.

A **disclaimer** appears on load and is reachable again from the `?` button. It looks more
authoritative than it is, so the caveats go in front of the map rather than in a footnote.

**Station names** appear as HTML over the canvas, in Japanese or romanised (toggle bottom-left).
Which ones show is importance against distance: zoomed out to the whole region only the six
national hubs are labelled, and more fill in as the camera closes on somewhere. Romanisation comes
from OSM's `name:en` — nothing in 日暮里 says "Nippori", so the reading has to come from a source
that records it — and covers 99% of the 1914 clustered station areas.

Platforms merge into one marker only when the operators agree on the station's **name**. Merging on
proximity alone conflated stations that are simply neighbours — 西武新宿 (Seibu) and 新宿西口 (Toei
Oedo) are 130 m apart on different lines, as are 代々木 (JR) and 南新宿 (Odakyu). Where the operators
do agree, as at 新宿 across seven lines, one dot is right.

**Clicking** a line in the legend flies the camera to it, framed from above — the shape of a route
is a plan-view fact, and finding one line among 147 by eye is most of the work. Clicking a company's
name frames all of its lines; the `▸` beside it is the only thing that expands or collapses it.

**Filtering:** tick a company in the legend to show only its lines, or tick individual lines. An
unticked box means *no opinion*, so nothing ticked shows everything, and a ticked company narrows
to its own ticked lines as soon as there are any — you never have to untick the company first.
Trains, station markers and labels all follow the filter; the coastline does not.


The clock opens at the current time and runs at **×60**, a minute a second. Real time is the honest
default and the wrong one: at network zoom a train covers about a third of a pixel per second, so
the map looks like a still image of a railway. `now` snaps back to real time at ×1.

**Mouse:** drag to pan, shift-drag (or right-drag) to orbit, wheel to zoom toward the pointer.

**Touch:** one finger pans; **double-tap and slide** zooms one-handed, down to zoom in; two fingers
pinch to zoom, twist to rotate, and drag up or down to tilt. Tilt is the one a phone has no other
way to reach, and a station x-ray is unreadable from directly overhead. Both zoom gestures anchor
where you touched, so the thing you are aiming at stays under your finger.

The line legend collapses to a single bar — closed by default on a phone, where 147 lines would
otherwise cover half the screen. The clock panel scrubs through the service day and picks a date — holidays select
the holiday timetable, so a Tuesday that happens to be 山の日 runs a Sunday service.

Station areas are drawn as rings sized by how many lines meet there, so interchanges stand out
from single-line stops. Zoom in past ~1.6 km and trains stop being dots and become chains of
carriages that bend through curves, draw into platforms, and run on the left so opposing
services pass rather than intersect. Inside Shinjuku they descend to their real platforms —
Oedo at −38.5 m, Marunouchi at −11 m, JR at grade — matching the x-ray around them — car counts are estimated per line,
since no open source publishes them.

Five complexes are modelled — Shinjuku, Shibuya, Tokyo, Akasaka-Mitsuke/Nagatachō and Ikebukuro —
and the picker at the bottom left flies you into one. Only the complex you are near is drawn; the
others would be clutter on the horizon.

`npm run fetch` needs no API key or account. It takes a few minutes on a cold cache and
is fully resumable — already-downloaded files are skipped.

## Scripts

| Script | Does |
| --- | --- |
| `npm run dev` | esbuild dev server on :8080, rebuilds on save |
| `npm run build` | Bundle to `build/` for the dev server |
| `npm run dist` | Assemble the publishable site into `dist/` |
| `npm run fetch` | All three fetchers below |
| `npm run fetch:odpt` | Timetables, stations, calendars, live trains |
| `npm run fetch:n02` | Every rail line and station in Japan |
| `npm run fetch:basemap` | Coastline, rivers, lakes for the network view |
| `npm run fetch:osm` | Shinjuku complex indoor geometry from Overpass |
| `npm run assets` | Build both `.stn` bundles from `data/raw/` |
| `npm run build:basemap` | Coast/rivers/lakes/all-rail → `assets/basemap.stn` |
| `npm run build:timetable` | Routes + schedules → `assets/timetables.stn` |
| `npm run build:complex` | OSM indoor geometry → `assets/complex-shinjuku.stn` |
| `npm run typecheck` | `tsc` over `src/` and `tools/` separately |
| `npm run lint` / `npm run fix` | gts |
| `npm run check` | typecheck + lint + test, as CI runs them |
| `npm test` | Node test runner |

## Deploying

`.github/workflows/pages.yml` builds and publishes to GitHub Pages on every push to
`main`; pull requests run the same checks without deploying.

**One-time setup:** in the repository's *Settings → Pages*, set **Source** to
**GitHub Actions**. The workflow uses the first-party `upload-pages-artifact` /
`deploy-pages` actions rather than pushing to a `gh-pages` branch — no third-party
action, no build output in git history. If you would rather have a real `gh-pages`
branch, that is a swap of the final step.

The site is served from `https://<user>.github.io/<repo>/`, so **every path in the page
is document-relative**. A leading `/` would resolve against the domain root and 404;
the workflow greps for that and fails the build, because the symptom is a blank page
with only a console error.

Build it locally exactly as CI does:

```sh
npm run dist        # -> dist/, ready to serve from any base path
```

## Data

Everything is open data and nothing needs credentials today.

**The generated `assets/*.stn` files are committed** (5 MB). They change only when the
upstream open data does — roughly yearly — and committing them means a clone runs
without first pulling ~350 MB from MLIT, Overpass and ODPT, and CI never hammers those
free services. Refresh them deliberately:

```sh
npm run fetch && npm run assets && git add assets/
```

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

## Verifying changes

```sh
npm run check      # typecheck + lint + test, same order CI runs them
```

Two traps that made local checks disagree with CI, both now fixed but worth knowing:

- **Trust exit codes, not greps.** `tsc` colourises its output, so the text is
  `error<ESC>[0m<ESC>[90m TS2345` and a plain `grep "error TS"` matches nothing and
  reports success. Every script here fails loudly via its exit status; check that.
- **`composite`/`incremental` is off deliberately.** gts's base config enables it, and
  combined with `noEmit` the `.tsbuildinfo` cache replayed a stale success: a genuine
  type error appeared on a cold run and vanished on the next. A few seconds of
  rechecking is worth a gate that can be trusted.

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
