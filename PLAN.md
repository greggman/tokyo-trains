# tokyo-trains — X-Ray 3D Tokyo Station Viewer

A browser-based, library-free 3D viewer that renders Tokyo's rail **station complexes** as
translucent "x-ray" cutaways seen from outside, with trains moving through them driven by
published timetables and a user-controlled clock.

The first target is Shinjuku, which is not a station but a ten-operator warren spanning JR,
Odakyu, Keio, Keio New Line, Tokyo Metro, three Toei lines across two separately-named Oedo
stations, and — through Subnade and Metro Promenade — Seibu-Shinjuku and Shinjuku-sanchome.
For this project's purposes that entire thing is **one structure**, and the design assumes it
from the start.

Companion docs:

- [docs/data-sources.md](docs/data-sources.md) — where the data comes from, licenses, gotchas
- [docs/architecture.md](docs/architecture.md) — module layout, formats, renderer, camera, streaming

**Build order (agreed):** M0 ✅ → M1 network view ✅ → M2 Shinjuku x-ray ✅ → **M3
platform-level trains (next)** → M4 streaming, then Shibuya → Tokyo → Ueno → Ikebukuro → M5 UI.
See §5.

---

## 1. What we are building

**The view.** Camera orbits *outside* the whole complex. Structure (platforms, concourses,
passages, shafts, tunnels) is drawn as translucent shells with fresnel edge-lighting plus
additive crease lines, so nested levels stay legible instead of turning to mush. Trains are
the only near-opaque, emissive things in the scene — they read as glowing worms threading
through a glass ant farm.

**The motion.** Every train's position is a pure function `pose(trainId, t)`. No simulation
state, no integration. Scrubbing the clock to 07:42:15 is the same cost as playing forward.
This is the single most important architectural constraint in the project and it falls out
naturally from timetable data: a train is a list of `(stop, arrive, depart)` and a track is
an arc-length-parameterized polyline.

**The scale.** Eventually: many complexes plus every connecting pedestrian passage. That rules
out hand-modeling. Geometry must be **procedurally generated offline** from annotated 2D
vector data (footprints + level + depth), which is exactly what the open data gives us.

---

## 2. Key decisions (and why)

### 2.1 The unit is a *complex*, not a station

"Shinjuku Station" is not one station and JR is a small fraction of it. What the viewer must
render is a single continuous pedestrian volume spanning at minimum:

| Operator | Station(s) | Notes |
| --- | --- | --- |
| JR East | 新宿 (Yamanote, Chuo Rapid, Chuo-Sobu, Saikyo, Shonan-Shinjuku, limited express) | platforms 1–16 |
| Odakyu | 新宿 (Odawara Line terminal) | two stacked platform decks, ground + basement |
| Keio | 新宿 (Keio Line terminal) | underground, west side |
| Keio | 新線新宿 (Keio New Line) | separate, deeper platforms; through-runs onto Toei Shinjuku |
| Tokyo Metro | 新宿 M-08 (Marunouchi) | |
| Toei | 新宿 S-01 (Shinjuku Line) | physically adjacent to Keio New Line |
| Toei | 新宿 E-27 (Oedo) | |
| Toei | **新宿西口 E-01 (Oedo)** | a *second, separately named* Oedo station in the same complex |
| Seibu | 西武新宿 | joined via 新宿サブナード (Subnade) |
| Tokyo Metro / Toei | 新宿三丁目 M-09 / F-13 / S-02 | joined via メトロプロムナード (Metro Promenade) |

Plus the retail/circulation spine that carries the connections: Subnade, Metro Promenade, 京王
モール, 小田急エース, the 西口地下広場, Lumine / Mylord / NEWoMan, and Busta Shinjuku at the New
South exit.

**Where the complex ends:** 西新宿 (Nishi-Shinjuku, Marunouchi M-07) and 都庁前 (Tochomae, Oedo
E-28) are **not** underground-connected to Shinjuku. They are connected to *each other*, so they
form their own separate, smaller complex. This matters more than it looks — Tochomae is closer
to Shinjuku than Shinjuku-sanchome is, sits on a line that serves Shinjuku twice, and carries
"Shinjuku" in its neighbour's name, yet is not in the complex. **Membership is walkable
connectivity, established by hand; it can never be inferred from distance, name, or shared
line.** See [docs/data-sources.md](docs/data-sources.md) §0.1 — it makes a good regression test.

So the atomic asset is a **complex**: a maximal connected pedestrian volume. A *station* is a
labelled sub-feature inside it — a set of platforms belonging to one operator, carrying ODPT
station IDs. Two consequences that ripple through everything:

- The name "Shinjuku" maps to *many* ODPT station IDs across many operators, and a single
  operator can own two differently-named stations (Oedo 新宿 and 新宿西口) in one complex.
  Search, selection, and the transfer graph all operate on complexes; timetables bind to
  station IDs.
- There is no global level stack. Odakyu's B2 and Oedo's B5 are unrelated numbers surveyed by
  different parties. Level indices are only locally meaningful — see §2.3.

### 2.2 Geometry is generated, not authored

No single open dataset contains the whole complex, but between two sources most of it exists in
2D-plus-level form:

- **PLATEAU's 地下街 model (LOD1, LOD4 in the navigation use cases)** is a *primary* geometry
  source, not decoration. Subnade, Metro Promenade, the Keio and Odakyu malls and the west-exit
  concourse **are** the connective tissue of this complex — the thing that makes it one
  structure rather than ten stations. PLATEAU also supplies terrain and surrounding buildings.
- **OSM indoor/railway topology** supplies what PLATEAU does not model: platform polygons per
  operator, track centerlines, stairs/escalators/lifts, ticket gates, and the level tags.

The offline pipeline **extrudes** these into shells — platform slabs, concourse floor plates,
corridor tubes, tunnel bores, ramps, void shafts — and stitches them into one complex. Neither
source is complete; the generator merges both plus a hand-authored patch overlay.

This is a feature, not a compromise. The x-ray aesthetic wants clean abstracted volumes, and a
generator scales to 100 complexes while a modeler does not.

### 2.3 Vertical position is authored per sub-area, and the complex is not a layer cake

OSM gives `level=-3` but not "−24.5 m", and — more importantly at this scale — `level` is only
consistent *within* one operator's part of the complex. Odakyu's B2 and Toei Oedo's B5 were
numbered by different parties decades apart and share no datum. The complex is a set of
interlocking, independently-numbered stacks that happen to touch.

So depths come from a hand-curated `levels.json` keyed by **(complex, sub-area)** where a
sub-area is roughly "one operator's station box or one mall": Keio New Line ≈ −25 m, Oedo 新宿
≈ −35 m, Marunouchi ≈ −10 m, Subnade ≈ −5 m, JR platforms ≈ +2 m. Every entry carries a source
citation, seeded from published references and refined against PLATEAU's underground model.

Two rules follow: the renderer's "level" selector groups by **elevation band across the whole
complex**, not by OSM level index; and where two sub-areas' geometry interpenetrates after
extrusion, that is a data bug to fix in the patch overlay, not something to hide.

### 2.4 Three zoom tiers, one continuous world

Zooming all the way out shows the **whole network**: every line as a coloured polyline, every
train as a dot, over a land/water silhouette. Zooming in resolves a complex into its x-ray
interior. These are not two apps — they are one camera moving through one ENU world, with a
distance-driven blend between representations.

| Tier | Camera distance | Structure | Trains |
| --- | --- | --- | --- |
| **Network** | > ~8 km | All lines as polylines; land/water backdrop; complexes as dots | Instanced dots/squares, colour = line |
| **District** | ~8 km – 400 m | Complex far-proxies (hull + silhouette); lines still visible | Short capsules |
| **Complex** | < ~400 m | Full x-ray interior, sub-areas, bands | Full multi-car trains on real track polylines |

Everything cross-fades on `smoothstep` over camera distance; nothing pops. The train *position*
function is identical at every tier — only the representation changes — which is the payoff for
making `pose(trainId, t)` pure. A dot at network scale and a ten-car train at platform scale are
the same call with different geometry.

Two consequences worth planning for:

- **Line coverage and train coverage are independent.** N02 gives us every line in Japan with no
  key, so the network view can be complete on day one; trains only appear on lines whose
  timetables we hold. Show ungated lines dimmed, and be explicit in the UI about which lines are
  live rather than implying an empty line has no service.
- **The network view is buildable before any station modelling exists**, which reorders the
  milestones — see §5.

### 2.5 WebGPU first, WebGL2 as a fallback ✅

Both backends exist. WebGPU is used whenever the browser gives us an adapter and a device;
WebGL2 takes over when it does not. The fallback is **not** reduced scope in the end: it draws
the same scene, in the same order, with the same depth rules, and a pixel diff of the two puts
0.06% of pixels more than 60/255 apart — thin-line anti-aliasing, nothing structural.

**There is no RHI, and that turned out to be the right call.** The plan said to extract one once
a second backend existed and could argue back. It argued back, and what it said was that the
seam does not belong at the graphics API. Abstracting there means writing a WebGPU emulator on
top of WebGL2 and reimplementing the same five shaders through it, and the two APIs disagree
in precisely the places such a layer would have to paper over — WebGL2 has no storage buffers,
so every shader that indexes one has to be *restructured*, not merely retargeted.

So the seam is at **what is being drawn** (`src/render/api.ts`): setLines, setComplex,
updateTrains, updateCars, render. One interface, two idiomatic implementations. The shaders had
to be written twice regardless, because WGSL and GLSL are different languages, and an RHI would
not have changed that.

What keeps the two honest is tests rather than shared code: strides must equal the sum of their
attribute sizes, every declared attribute must exist in its shader, and any tuning constant in a
`.wgsl` must appear in the matching `.glsl` unless the divergence is declared with a reason.

### 2.6 Custom binary asset format, not glTF

We control both producer and consumer, and we need per-sub-area/per-level/per-LOD chunking,
arc-length track data, and stop-point metadata that glTF has no place for. A GLB-like container
(`magic | JSON manifest chunk | binary chunks`) is ~200 lines to read and lets us stream one
operator's box or one mall out of a complex independently — which matters, because Shinjuku as
a whole is far too big to be a single load. See [docs/architecture.md](docs/architecture.md) §4.

### 2.7 One world origin, camera-relative rendering

Single ENU origin at Shinjuku (35.6896 N, 139.7006 E). Tokyo spans ~40 km; float32 at 40 km
has ~4 mm resolution, which is fine for geometry but not for a camera sitting still. CPU keeps
doubles, GPU gets camera-relative float32. Render space is Y-up right-handed:
`x = East, y = Up, z = South`.

---

## 3. Tech stack

| Concern | Choice |
| --- | --- |
| Language | TypeScript, strict, ESM, no runtime deps |
| Bundler | esbuild (dev server + watch + prod bundle) |
| Lint/format | gts |
| Rendering | WebGPU (WGSL) primary, WebGL2 (GLSL ES 3.0) fallback |
| Workers | Web Workers for asset decode + timetable indexing |
| Offline tools | Node + TypeScript under `tools/`, run via esbuild-register or tsx |
| Visual tests | headless Chrome screenshots (adapt `~/src/webgpu-puppeteer`) |

No three.js, no gl-matrix, no CityGML library. Math, parsing, and the scene graph are ours.

---

## 4. Data sources — summary

Full detail and links in [docs/data-sources.md](docs/data-sources.md).

**Nothing in this project is currently blocked on the pending ODPT approval.** The key-free
public endpoint `https://api-public.odpt.org/api/v4/` serves the full CC BY 4.0 Toei dataset —
timetables, stations, calendars *and* live train positions — and Toei runs the Oedo and Shinjuku
Lines, which is three of the Shinjuku complex's platform sets including both Oedo stations.
Every other source below (OSM, PLATEAU, N02, coastline, holidays) needs no key at all. See
[docs/data-sources.md](docs/data-sources.md) §2.0 for the verified endpoint inventory.

| Need | Source | License note |
| --- | --- | --- |
| Timetables (train + station), station metadata, line/station order, realtime | **ODPT** (公共交通オープンデータセンター) REST API | **Toei: CC BY 4.0, no key needed today.** Others need an approved account; mixed Basic / CC BY / *Challenge-limited*. **Verify per operator before redistributing.** |
| Every rail line in Japan (network view) + land/water backdrop | **国土数値情報 N02**, OSM land polygons, **C23 / W05 / W09** | Open / ODbL, attribution |
| Per-operator platform topology, tracks, stairs, gates, entrances, level tags | **OpenStreetMap** via Overpass | **ODbL** — derived database is share-alike. Attribution required. |
| **Underground malls and passages (地下街 LOD1/LOD4)** — the connective tissue — plus terrain and surrounding buildings | **PLATEAU** 3D都市モデル 新宿区 (CityGML / 3D Tiles) | Free incl. commercial use, per PLATEAU terms |
| Nationwide line + station geometry (inter-station track, other cities) | **国土数値情報 N02 鉄道データ** (MLIT) | Open, attribution |
| Japanese public holidays (calendar selection) | 内閣府 `syukujitsu.csv` | Public domain-ish |

**Two licensing landmines to resolve in M0, before writing the pipeline:**

1. **OSM is ODbL.** Geometry derived from OSM makes our generated complex bundles a *derived
   database*, which must be released under ODbL. Rendered images are "Produced Work" and are
   unencumbered. If the bundles need a different license, the OSM-derived parts must be kept
   separable, or replaced with N02 + PLATEAU + our own tracing.
2. **Per-operator timetable licensing is uneven, and it is not just a JR question.** JR East's
   timetables have historically sat under the Challenge-limited license, and Odakyu currently
   exposes Challenge-limited resources too. With ten operators in one complex we should expect
   a patchwork. Record the exact license for **each** of JR East, Tokyo Metro, Toei, Odakyu,
   Keio and Seibu at registration.

   The complex framing makes this much less dangerous than it looked: Tokyo Metro (Marunouchi,
   Fukutoshin) and Toei (Shinjuku Line, Oedo ×2) alone are under the Basic License and give us
   six platform sets and a constant flow of trains. Each operator is an independently
   attachable data layer; none of them is load-bearing for the milestone.

---

## 5. Milestones

### M0 — Foundations (no rendering yet) — ✅ done

Delivered: esbuild dev server + gts + split `src`/`tools` tsconfigs; `fetch-odpt.ts` against the
key-free public endpoint with two-level cap paging; `fetch-n02.ts` and `fetch-basemap.ts` over
KSJ; data-shape guard tests. `npm run fetch` pulls ~350 MB reproducibly with no credentials, and
headless WebGPU is confirmed working for the M1 golden-screenshot harness.

Still outstanding from the original M0 list: `fetch-osm.ts`, `fetch-plateau.ts`,
`make-fixture.ts` and `complexes.json` — none are needed until M2, so they move there.


- Repo scaffold: esbuild dev server with HMR-ish reload, gts, tsconfig strict, npm scripts.
- **Build against the key-free public endpoint from day one** (§4). Structure `fetch-odpt.ts` so
  the key is an optional parameter and the base URL is configurable — when approval lands, more
  operators appear and nothing else changes.
- Record the license terms for the other nine operators in `docs/data-sources.md` when the key
  arrives; Toei is already confirmed CC BY 4.0.
- `tools/make-fixture.ts` — ODPT-shaped synthetic data for operators we cannot yet fetch,
  modelled on the real Toei records so the ingest path is identical. Real geometry, invented
  times, **visibly badged as fabricated** (see [docs/data-sources.md](docs/data-sources.md) §5.7).
- **Author `data/curated/complexes.json` for Shinjuku** — the sub-area list, and the mapping
  from the complex to every ODPT station ID it contains (§2.1). This file is the spine of the
  project and everything downstream keys off it.
- `tools/fetch-odpt.ts` — pull and cache `Railway`, `Station`, `TrainTimetable`,
  `StationTimetable`, `RailDirection`, `TrainType`, `Calendar` for **all** operators named in
  `complexes.json`. Never hit the API from the browser at dev time.
- `tools/fetch-osm.ts` — Overpass query over the full complex bbox (Seibu-Shinjuku in the
  north-east to Busta in the south, Tocho passage in the west — roughly 1.4 × 1.2 km, not a
  station footprint), cached to `data/raw/osm/`.
- `tools/fetch-plateau.ts` — Shinjuku Ward CityGML, extract the 地下街 features.
- `tools/fetch-n02.ts` + `fetch-basemap.ts` — all Japan rail geometry, coastline, rivers, lakes.
- Decide the OSM/ODbL question and write it down.

**Done when:** `npm run fetch` populates `data/raw/` reproducibly, `complexes.json` accounts for
every operator in §2.1, and the license story is settled.

### M1 — Network view — ✅ done

First, because it is fully unblocked and it de-risks the hardest shared machinery — the clock,
`pose(trainId, t)`, the camera, the line renderer — against real Toei data without waiting on a
key or writing a single line of geometry extrusion.

**Delivered.** 5600 Toei trains over a Kanto backdrop, positions derived purely from published
timetables and a user-controlled clock. `npm run assets` builds a 239 KiB basemap (coast, rivers,
lakes, every Kanto rail line) and a 1.3 MiB timetable bundle; the page loads both and runs.
26 tests, lint and typecheck clean.

Measured behaviour, which is the real acceptance test: **Wednesday 08:00 → 162 trains running;
Wednesday 14:00 → 98; Sunday 08:00 → 104 and flat all day; 04:00 → zero.** That weekday rush /
midday / weekend shape falls straight out of the data.

Three bugs worth remembering, all found by tests rather than by looking:

1. **Oedo loop collapse (27 km per second).** Tochomae closes the Oedo Line's "6" shape and so
   appears *twice* in station order; resolving its id to one arc turned an 0.8 km hop into a
   27.6 km leap. Fixed by picking the occurrence nearest the previous stop.
2. **Zero-duration tram runs.** Minute-resolution times give the Arakawa tram 460 m hops in
   zero seconds. Fixed by borrowing up to 60 s from each adjacent dwell.
3. **Triangular speed fallback doubling peak speed** to 180 km/h on 75 km/h track. Replaced
   with constant speed, which is what a schedule-limited train actually does.

Max instantaneous speed went from 1966 km/h to 100 km/h across all 14.3 M sampled positions.

**Deferred to M2 deliberately:** station positions snap to the nearest route *vertex* (up to
90 m error) — sub-pixel here, but platform-level work needs nearest-point-on-segment. The land
/water backdrop is outlines only, not fills.

- Math lib (`vec3/vec4/mat4/quat`, doubles on CPU), ENU projection, camera-relative transforms.
- RHI over WebGPU; orbit camera with critically-damped smoothing.
- Land/water backdrop: simplified coast + rivers + lakes as one static chunk.
- All Japanese rail lines from N02 as instanced screen-space-width polylines, coloured from
  `odpt:color` where known. `lines.ts` is written once here and reused for x-ray crease edges.
- Timetable ingest and compaction; `pose(trainId, t)`; trains as instanced dots.
- Clock UI: now / play-pause / rate (×1 … ×600) / date picker with holiday-aware calendar.
- Honest coverage indication: lines without timetable data are dimmed and labelled as such, not
  silently shown empty.

**Extended after M2** to the whole Kanto network: 147 lines, every major operator. Since ODPT
serves only Toei without a key, the other 141 run fabricated schedules, drawn lighter and
declared in the legend. The generator is stored rather than its ~50,000 invented trains — see
docs/architecture.md §6.3.5.

**Done when:** you can watch Toei's trains circulate over a recognisable Tokyo and see the
network go quiet overnight — and scrubbing the clock is instant. ✅

### M2 — X-ray of the whole Shinjuku complex — ✅ done (OSM only)

- **Author `data/curated/complexes.json` for Shinjuku** — the sub-area list, and the mapping from
  the complex to every ODPT station ID it contains (§2.1). The spine of the project.
- `tools/build-complex.ts` v1 — extrude OSM platform polygons and passage ways **and** PLATEAU
  地下街 solids, place them by sub-area depth from `levels.json`, stitch into one bundle.
- X-ray shading: fresnel-weighted alpha, weighted-blended OIT, additive crease lines, depth fog.
- Per-sub-area tinting, so the ten operators are visually separable from the first frame.
- Zoom-tier cross-fade (§2.4) from the M1 network view down into the complex.

**Done when:** you can orbit the complex and trace the continuous volume from Seibu-Shinjuku
through Subnade, across the JR box, down to Oedo — and tell the two Oedo stations apart. ✅

**Delivered.** 28,314 triangles extruded from OSM, cross-fading in from the network view as the
camera closes. The vertical model came out right and is now asserted by tests:

| sub-area | platform depth |
| --- | --- |
| Seibu-Shinjuku | +9.4 m (elevated) |
| JR | −0.6 m |
| Odakyu | −6.1 … 0.0 m (two stacked decks) |
| Marunouchi M-08 | −11.6 m |
| Keio | −17.1 m |
| **Oedo 新宿西口 E-01** | **−22.6 m** |
| **Oedo 新宿 E-27** | **−39.1 m** |

Both Oedo stations, one line, one complex, 16 m apart vertically.

**Vertical exaggeration was added, then removed.** A complex 1.5 km wide and 60 m deep is a 25:1
aspect, and at true scale the layering collapsed into a plane — so heights were stretched ×4 and the
distortion labelled in the UI. It was treating a symptom. The layers were flat because the geometry
was: corridors were centrelines, platforms outlines, stairs drawn once per floor. Once those became
volumes the exaggeration made things visibly worse, and both it and its toggle are gone.

**PLATEAU is deferred, and the audit is why.** PLAN §2.2 assumed the 地下街 model was the primary
source for the connective tissue. In fact OSM's level −1 layer carries 1914 ways (1274 of them
walls) and already covers the underground concourses densely, so the complex stands up without
it. PLATEAU moves to an enrichment pass — retail malls and depth cross-checking — rather than a
prerequisite. See docs/data-sources.md §3.

**Also deferred:** the separate additive crease-line pass. The fresnel rim in the x-ray shader
does enough edge work at this scale that a second pass was not yet earning its cost.

This is a deliberately hard milestone. Getting one operator on screen proves almost nothing about
a project whose whole difficulty is that ten of them interlock; better to meet that early
than in month four.

### M3 — Trains down to platform level

M1 puts trains on the map; this puts them on the *tracks*, which is a different problem —
network-scale interpolation between station coordinates is not good enough once you can see the
platform they are pulling into.

- Track graph: polylines in complex-local coords, arc-length LUT, stop points bound to ODPT
  station IDs + `railDirection` (never by name — §2.1).
- Full multi-car placement by arc-length offset so cars articulate around curves; emissive boxes
  with headlight glow.
- **Terminal and through-running behaviour**, which this complex forces on us early: Odakyu and
  Keio terminate and reverse here; Keio New Line trains through-run onto the Toei Shinjuku Line
  and change operator mid-journey. A train's route is not always one railway.
- Loop-line rail directions (`InnerLoop`/`OuterLoop`, as the Oedo Line uses) alongside the
  ordinary up/down pair.

**Done when:** at 08:00 on a Tuesday the complex is visibly seething and at 03:00 it is empty,
and a Keio New Line train runs through onto the Shinjuku Line without teleporting.

### M4 — Streaming and more complexes

- Region manifest → complex bundles → per-sub-area, per-level chunks; priority queue by camera
  distance, decode in a worker, IndexedDB cache with content hashing.
- **Shinjuku alone will not fit in one eager load** — chunked streaming within a single complex
  is the first thing to prove, before any second complex exists.
- LOD: per-complex "far" proxy (single hull + line silhouette) vs per-sub-area full detail,
  feeding the District tier of §2.4.
- Then work through the complexes in order: **Shibuya → Tokyo → Ueno → Ikebukuro.** Each one
  should be cheaper than the last; if it isn't, the generator is too Shinjuku-specific and that
  is the signal to go fix it rather than push on.

Each has its own character worth anticipating: Shibuya is vertically dramatic (Fukutoshin and
Toyoko deep below, Ginza elevated *above* the JR tracks) and under continuous redevelopment, so
OSM and PLATEAU may disagree about what currently exists. Tokyo adds Keiyo's famously distant
underground platforms and the long Marunouchi/Yaesu concourses. Ueno stacks JR over Ginza and
Hibiya with the Shinkansen deep underneath.

**Done when:** you can fly between complexes with bounded memory and no hitch, and panning
around inside Shinjuku streams sub-areas in and out invisibly.

### M5 — UI and polish

- **Two-tier selector and search.** Searching "Shinjuku" must resolve to the *complex*, then
  offer its stations and platforms within — not return ten flat rows for the same place. Index
  covers JA / kana / romaji / EN plus aliases, over complexes, stations and sub-areas alike.
- Mobile camera: 1-finger orbit, 2-finger pinch-dolly + pan + twist; inertia; the same damped
  spring as desktop so "fly to" is one code path — targets can be a complex, a station box, or
  a single platform.
- Picking via ID buffer; hover/select highlights a sub-area, an elevation band, or a train, and
  dims the rest. At Shinjuku's density this is a **navigation requirement**, not polish.
- Labels: SDF text atlas, screen-space, depth-faded. Operator-coloured, because "which Oedo
  station is this" is a question the user will actually have.
- Realtime mode: ODPT `odpt:Train` in-service positions blended against schedule.

---

## 6. Risks

| Risk | Mitigation |
| --- | --- |
| ODPT approval is pending / never arrives | **Not blocking.** Toei is live key-free under CC BY 4.0 and covers three Shinjuku platform sets; every other data source needs no key. Synthetic fixtures (§5.7 of data-sources) fill gaps, visibly badged |
| Patchwork operator licensing (JR East, Odakyu at minimum) | Every operator is an independently attachable layer; Toei alone carries M1 and much of M3 |
| Network view implies coverage we don't have — an empty line reads as "no service" | Lines without timetable data are dimmed and explicitly labelled; never render absence as emptiness |
| Synthetic data mistaken for real | `FIXTURE-` ID prefix, UI badge, and a build check that fixtures never ship in a release bundle unless deliberately enabled |
| OSM indoor coverage across the complex is uneven — good on some operators' boxes, sparse on others | Generator degrades gracefully; hand-authored patch overlay per sub-area in `data/curated/patches/`; PLATEAU covers the malls where OSM is thin |
| PLATEAU 地下街 and OSM disagree at seams, or use different height datums | Calibrate the datum offset once and document it; seams are a reviewed data task in M1, not a runtime hack |
| ODbL share-alike conflicts with intended license | Keep OSM-derived chunks separable and provenance-tagged; N02 + PLATEAU + own tracing as escape hatch |
| Two render backends double the work | WebGL2 backend is explicitly reduced-scope and gated behind a feature matrix; ship WebGPU-only if schedule slips |
| Depths are guesses, and there is no single level datum across the complex | `levels.json` keyed by sub-area, every entry carrying a source citation |
| The complex is large enough that a naive load is untenable | Chunked streaming is proven *within* Shinjuku in M3, before any second complex |

---

## 7. Immediate next steps

1. Scaffold the repo (M0 tooling) — half a day. **Do not wait on the ODPT key**; point
   `fetch-odpt.ts` at `api-public.odpt.org/api/v4/` and make the key optional.
2. Pull the whole Toei dataset (six railways, ~2600 train timetables, 149 stations) and N02.
   Between them, M1 has everything it needs.
3. **Write `complexes.json` for Shinjuku by hand** — enumerate the sub-areas, the ten-plus ODPT
   station IDs, and the connections between them. Toei's four Shinjuku-area station IDs are
   already confirmed in [docs/data-sources.md](docs/data-sources.md) §2.0; the rest must be
   filled in when the key arrives or stubbed from OSM in the meantime. Include the
   Nishi-Shinjuku/Tochomae *exclusion* as a test case.
4. Run the Overpass query over the full complex bbox and *look at it* — specifically, check
   coverage operator by operator. The variance between the well-mapped and sparse parts
   determines how much of M2's generator is automatic versus patched, and that is currently the
   single biggest unknown in the schedule.
