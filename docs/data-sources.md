# Data Sources

Everything here is open data. Nothing is scraped. Links and license notes were checked in
August 2026 — **re-verify licenses at registration time**, they have changed before.

---

## 0. The unit of data is a *complex*, not a station

See [PLAN.md](../PLAN.md) §2.1 for the full argument. Operationally: the Shinjuku complex spans
ten operators' stations plus the malls and passages joining them, and **no single query against
any one source returns it**. Every fetch below is scoped by the complex bbox — roughly
Seibu-Shinjuku in the north-east to Busta in the south to the Tocho passage in the west, about
1.4 × 1.2 km — not by a station node.

`data/curated/complexes.json` is the authority that ties it together: it lists sub-areas and
maps the complex to every ODPT station ID inside it. Note that one operator can own two
differently-named stations in the same complex (Toei Oedo 新宿 E-27 and 新宿西口 E-01), and that
a station name is not unique across operators. Never key anything on a station *name*.

### 0.1 Complex boundaries are walkable connectivity, not proximity

**西新宿 (Nishi-Shinjuku, Marunouchi M-07) and 都庁前 (Tochomae, Oedo E-28) are *not*
underground-connected to the Shinjuku complex. They are connected to each other.** They
therefore form their own separate, smaller complex — despite Tochomae sitting only ~700 m from
Shinjuku on a line that also serves it.

This is the cleanest illustration of why the model is what it is:

- **Name proximity is not connectivity.** "Nishi-Shinjuku" is not part of Shinjuku.
- **Geographic proximity is not connectivity.** Tochomae is closer to Shinjuku than
  Shinjuku-sanchome is, yet sanchome is *in* the complex and Tochomae is not.
- **Same-line is not connectivity.** The Oedo Line passes through Shinjuku 西口 E-01, Shinjuku
  E-27 *and* Tochomae E-28; two are in the complex and one is not.

So complex membership can only be established by checking **walkable underground/indoor paths**,
one connection at a time, by hand, into `complexes.json`. There is no query that derives it. Any
build-time check that infers membership from distance or name will get this exact case wrong,
which makes Nishi-Shinjuku/Tochomae a good permanent regression test.

## 1. Overview

| Layer | Source | Format | Role | Key? |
| --- | --- | --- | --- | --- |
| Timetables, stations, lines, realtime | ODPT | JSON-LD over REST | Train motion, station identity | **Toei: no key (§2.0).** Others: approved account |
| Platform boxes, tracks, stairs, gates | OpenStreetMap (Overpass) | OSM JSON | Geometry generator input | no |
| **Underground malls and passages**, buildings, terrain | PLATEAU 3D都市モデル | CityGML / 3D Tiles | **Primary** source for the connective tissue + depth calibration | no |
| Nationwide rail geometry | 国土数値情報 N02 | GeoJSON / Shapefile | Inter-station track + **every line in the network view** | no |
| Coast, rivers, lakes | OSM land polygons + 国土数値情報 C23/W05/W09 | Shapefile | Land/water backdrop at full zoom-out (§5.5) | no |
| Holidays | 内閣府 syukujitsu.csv | CSV | Calendar selection | no |

---

## 2. ODPT — 公共交通オープンデータセンター

The operational core of the project. Run by the Association for Open Data of Public
Transportation; successor to the old Tokyo Metro open data API (retired March 2022) and to the
Tokyo Public Transportation Open Data Challenge.

- Overview: <https://www.odpt.org/overview/>
- Developer site / registration: <https://developer.odpt.org/>
- Data catalog (CKAN): <https://ckan.odpt.org/>
- Challenge site: <https://tokyochallenge.odpt.org/>

**Registration is free** but approval is not instant. You get an API key (`acl:consumerKey`)
used as a query parameter. Data is served as JSON-LD; `@context` is
`http://vocab.odpt.org/context_odpt.jsonld`.

### 2.0 The public, key-free endpoint — use this now

**`https://api-public.odpt.org/api/v4/` requires no key and no approved account.** It serves the
CC BY 4.0 subset, which today means **Toei (東京都交通局) only** — but Toei is not a consolation
prize for this project, because it operates *both* the Oedo Line and the Shinjuku Line, and
therefore three of the Shinjuku complex's platform sets including both Oedo stations.

Verified working (August 2026), all without a key:

| Endpoint | Result |
| --- | --- |
| `odpt:Operator` | 1 — `odpt.Operator:Toei` |
| `odpt:Railway` | 6 — Asakusa, Mita, Shinjuku, Oedo, Arakawa, Nippori-Toneri |
| `odpt:Station` | 149, each with `geo:lat` / `geo:long` / `odpt:stationCode` |
| `odpt:TrainTimetable` | capped at **1000** per request — filter to page around it |
| `odpt:TrainTimetable?odpt:railway=odpt.Railway:Toei.Oedo` | 839 |
| `odpt:StationTimetable` | 634 |
| `odpt:Train` | ~95 **live in-service trains right now** |
| `odpt:Calendar` / `RailDirection` / `TrainType` / `TrainInformation` | 104 / 12 / 8 / 6 |

**The 1000-item cap is escaped by filtering**, not by an offset parameter: query per
`odpt:railway`, and per `odpt:calendar` if a single railway ever exceeds 1000. This is not
hypothetical — as fetched, **Arakawa (1060) and Asakusa (1260) both exceed it** and require the
second split. `tools/fetch-odpt.ts` implements both levels and throws rather than silently
returning truncated timetables if a railway/calendar pair still hits the cap.

Full fetched inventory: 6 railways, 149 stations, 634 station timetables, **5600 train
timetables** (122,258 individual calls), 6514 objects total, ~65 MB of JSON.

**Calendar names are per-railway, not global.** The Arakawa Line uses three separate calendars
(`Weekday`, `Saturday`, `Holiday`) while Asakusa uses two (`Weekday`, `SaturdayHoliday`). Do not
assume the Weekday/SaturdayHoliday pair — derive the calendar set per railway from its own data.
There are ~104 `odpt:Calendar` objects system-wide, so paging must narrow to the ones a railway
actually uses (read them off the truncated first batch) rather than iterating all of them.

Confirmed Shinjuku-area station IDs — note these are the real ones, not guesses:

| ID | Title | Code | lat, lon |
| --- | --- | --- | --- |
| `odpt.Station:Toei.Oedo.Shinjuku` | 新宿 | E-27 | 35.688462, 139.699019 |
| `odpt.Station:Toei.Oedo.ShinjukuNishiguchi` | 新宿西口 | E-01 | 35.693367, 139.699121 |
| `odpt.Station:Toei.Shinjuku.Shinjuku` | 新宿 | S-01 | 35.688433, 139.698418 |
| `odpt.Station:Toei.Shinjuku.ShinjukuSanchome` | 新宿三丁目 | S-02 | 35.691016, 139.706794 |
| `odpt.Station:Toei.Oedo.Tochomae` | 都庁前 | E-28 | 35.690607, 139.692677 |

The 540 m gap between E-27 and E-01 is a good sanity check on the two-Oedo-stations claim.

A real `odpt:TrainTimetable` record, for reference (Oedo, Saturday/holiday):

```jsonc
{
  "owl:sameAs": "odpt.TrainTimetable:Toei.Oedo.504A.SaturdayHoliday",
  "odpt:train": "odpt.Train:Toei.Oedo.504A",
  "odpt:railway": "odpt.Railway:Toei.Oedo",
  "odpt:calendar": "odpt.Calendar:SaturdayHoliday",
  "odpt:trainType": "odpt.TrainType:Toei.Local",
  "odpt:trainNumber": "504A",
  "odpt:railDirection": "odpt.RailDirection:InnerLoop",
  "odpt:originStation":      ["odpt.Station:Toei.Oedo.ShinOkachimachi"],
  "odpt:destinationStation": ["odpt.Station:Toei.Oedo.Tochomae"],
  "odpt:trainTimetableObject": [
    { "odpt:departureTime": "05:00",
      "odpt:departureStation": "odpt.Station:Toei.Oedo.ShinOkachimachi" }
  ]
}
```

Note the Oedo Line uses `InnerLoop`/`OuterLoop` rail directions rather than a simple up/down
pair. The single `trainTimetableObject` shown is the *first* stop, which is departure-only —
intermediate stops carry both arrival and departure (see the gotchas below).

**What is *not* on the public endpoint:** `odpt:Railway` carries no `ug:region` geometry, so
track centrelines must come from OSM and N02 regardless of key status. `odpt:Railway` *does*
carry `odpt:color`, which is exactly what the network view needs for line colours.

### 2.1 Classes we need

| Class | What it gives us |
| --- | --- |
| `odpt:Railway` | Line identity, `odpt:stationOrder[]` (`odpt:station` + `odpt:index`), sometimes `ug:region` GeoJSON LineString for the route |
| `odpt:Station` | Station identity, `dc:title` / `odpt:stationTitle` (ja + en), `geo:lat`/`geo:long`, `odpt:connectingRailway` (transfer graph!) |
| `odpt:TrainTimetable` | **The one that matters.** Per-train: `odpt:railway`, `odpt:calendar`, `odpt:trainNumber`, `odpt:trainType`, `odpt:railDirection`, and `odpt:trainTimetableObject[]` of `{odpt:index, odpt:departureStation, odpt:departureTime, odpt:arrivalStation, odpt:arrivalTime}` |
| `odpt:StationTimetable` | Per-station board view; useful for cross-checking and for operators that publish this but not TrainTimetable |
| `odpt:Calendar` | `odpt.Calendar:Weekday`, `odpt.Calendar:SaturdayHoliday`, plus operator-specific ones |
| `odpt:RailDirection` | Inbound/outbound → which of the paired tracks a train occupies |
| `odpt:TrainType` | Local / rapid / express — drives color and stopping pattern |
| `odpt:Train` | **Realtime** in-service train positions (`odpt:fromStation`, `odpt:toStation`, `odpt:delay`) — M4 |
| `odpt:TrainInformation` | Service disruption text — M4, nice-to-have |

### 2.2 Gotchas

- **`arrivalTime` may be absent.** Some operators publish departure only, and the generator then
  synthesizes an arrival by subtracting a per-station-type dwell (20–60 s).
  **Toei is not one of them** — measured over the full fetch, all 111,058 intermediate stops
  carry both arrival and departure; only the first stop (departure only) and last (arrival only)
  are one-sided. Real dwell times, no synthesis needed. Re-check per operator.
- **Times are minute-resolution, and that is coarser than the events.** Zero-second runs are
  common on closely-spaced stops (the Arakawa tram), and ~0.3% of runs imply speeds above the
  line limit. Both need handling in the builder — see docs/architecture.md §6.2.
- **Times past midnight.** Service days run past 24:00, but ODPT does *not* use "25:30" — it
  writes "00:30" and the sequence simply decreases across midnight (88 of 5600 Toei trains do
  this). Store everything as *seconds since service-day start (03:00 local)*: after that
  transform, all 5600 Toei trains are strictly monotonic. The 03:00 boundary is safe because no
  Toei service runs between 03:00 and 05:00.
- **`trainTimetableObject` entries can lack a station** at terminal/depot ends.
- **Calendar → date mapping is ours to do.** `SaturdayHoliday` needs the Japanese public
  holiday list; a Wednesday holiday uses the Saturday timetable.
- **Not every operator publishes every class.** Check coverage per operator before assuming.

### 2.3 Licensing — resolve before building

The catalog shows several distinct licenses in use:

- 公共交通オープンデータ基本ライセンス (Public Transportation Open Data **Basic License**)
- CC BY 4.0
- CC0 1.0
- 公共交通オープンデータチャレンジ限定ライセンス (**Challenge-limited License**) ← the problem one

The Challenge-limited license restricts use to the challenge context and restricts
redistribution. **JR East data has historically fallen under it, and Odakyu currently exposes
Challenge-limited resources too** (e.g. passenger survey data marked "Challenge 2026 limited").
With ten operators in one complex, expect a patchwork rather than a single answer.

> **Action:** at registration, fill in this table with the exact license *per operator per
> class*. Do not assume an operator's timetables share the license of its station data.

| Operator | Station | TrainTimetable | StationTimetable | Realtime | License |
| --- | --- | --- | --- | --- | --- |
| **Toei (東京都交通局)** | ✅ | ✅ | ✅ | ✅ | **CC BY 4.0 — confirmed, key-free (§2.0)** |
| JR East | ? | ? | ? | ? | ? |
| Tokyo Metro | ? | ? | ? | ? | ? |
| Odakyu | ? | ? | ? | ? | ? (Challenge-limited resources seen) |
| Keio | ? | ? | ? | ? | ? |
| Seibu | ? | ? | ? | ? | ? |

The complex framing is what de-risks this. Losing JR would once have killed the milestone;
now it costs one of ten operators. Tokyo Metro (Marunouchi, Fukutoshin) plus Toei (Shinjuku
Line, Oedo ×2) alone are under the Basic License and supply six platform sets. Structure the
pipeline so each operator is an independently attachable layer.

Attribution string required on-screen either way.

### 2.4 Through-running and terminals

Two schedule behaviours this complex forces us to handle from the start, both of which break a
naive "a train belongs to one railway" model:

- **Terminals.** Odakyu and Keio terminate at Shinjuku. Trains arrive, sit, reverse direction,
  and depart as a different train number. The visual (a train easing in, stopping, and leaving
  the way it came) matters a lot here — it's most of what you see on those platforms.
- **Through-running.** Keio New Line trains continue onto the Toei Shinjuku Line, changing
  operator mid-journey. `odpt:TrainTimetable` is per-railway, so a through service appears as
  two records that must be stitched — match on `odpt:previousTrainTimetable` /
  `odpt:nextTrainTimetable` where published, otherwise on train number and time continuity at
  the boundary station.

---

## 3. OpenStreetMap — platform boxes, tracks and vertical circulation

The only source with per-operator platform and track detail. Weakest exactly where PLATEAU is
strongest (the malls), so the two are complementary rather than redundant.

- Overpass API: <https://overpass-api.de/api/interpreter>
- Japan rail tagging conventions: <https://wiki.openstreetmap.org/wiki/OpenRailwayMap/Tagging_in_Japan>
- Indoor mapping: <https://wiki.openstreetmap.org/wiki/Indoor_Mapping>
- Platforms: <https://wiki.openstreetmap.org/wiki/Tag:railway=platform>

### 3.1 What we extract

| Tag | Becomes |
| --- | --- |
| `railway=platform` (area) | Platform slab, extruded to slab thickness at `level` height |
| `railway=rail` / `subway` + `layer`/`level` | Track centerline polyline |
| `highway=footway` + `indoor=yes` / `tunnel=yes` | Passage tube (extruded along the way, profile from `width`) |
| `highway=steps`, `highway=elevator`, `conveying=*` | Ramp / shaft connecting two levels |
| `indoor=room|corridor|area` + `level` | Concourse floor plate |
| `railway=subway_entrance`, `entrance=*` | Surface portal marker + passage endpoint |
| `level=*` / `layer=*` | Vertical index → metres via `levels.json` |

### 3.2 Gotchas

- Indoor coverage is **uneven by depth, not randomly**, which is better news than expected.
  Measured over the fetched Shinjuku bbox (26,041 elements, 5,951 unique ways):

  | OSM level | ways | dominant content |
  | --- | --- | --- |
  | +1 | 315 | rooms, steps |
  | 0 | 1114 | footways, walls, JR track |
  | **-1** | **1914** | **1274 walls — the main concourse layer** |
  | -2 | 436 | walls, footways |
  | -3 | 106 | walls, steps |
  | -4 / -5 / -7 | 25 / 13 / 7 | little more than the platform itself |

  Every operator is present with a `stop_area` relation (JR has 229 members, Marunouchi 70,
  both Oedo stations, Keio, Keio New Line, Odakyu, Seibu, all three at Shinjuku-sanchome), so
  the *identity* of every box is recoverable even where its geometry is thin.

- **The useful mass is not platforms.** There are only 36 `railway=platform` ways in the whole
  complex, against 1659 `indoor=wall`, 696 closed footprints and 2034 footways. A generator
  built around platform polygons would find almost nothing; walls carry the image.

- **This revises PLAN.md §2.2's assumption** that PLATEAU's 地下街 model is the primary source
  for the connective tissue. OSM's level -1 layer already covers the underground concourses
  densely. PLATEAU remains valuable for the retail malls and for cross-checking depths, but it
  is an enrichment rather than a prerequisite.
- **`level` is only locally consistent.** Different operators' boxes were surveyed by different
  mappers against different reference floors; `level=-2` in the Odakyu box and `level=-2` under
  Metro Promenade are not the same elevation. Resolve levels per sub-area via `levels.json`,
  never globally.
- `level` may be a range (`level=-2;-1`) or fractional (`level=0.5` for mezzanines). Parse both.
- Ways are 2D. All height comes from us.
- Watch for the two Oedo stations and the Keio New Line / Toei Shinjuku Line adjacency — these
  are the places where OSM's own naming is genuinely ambiguous and where a
  match-station-by-name shortcut will silently produce wrong geometry. Concretely: the bare
  `stop_area` name **新宿** is shared by JR, Odakyu and Keio, so sub-areas must be resolved by
  `operator` first and by name only when it is unambiguous.

### 3.4 Two Overpass traps

Both cost real debugging time and neither announces itself:

- **Every element is returned twice.** `out body` emits the tagged copy and `out skel qt`
  emits an untagged skeleton afterwards. Building a map by id with last-write-wins silently
  strips the tags off almost everything — the symptom is a classifier that suddenly matches
  nothing. Prefer whichever copy has tags.
- **Ways are returned whole.** Recursion pulls in every node of any way that touches the bbox,
  so a single rail line drags the model kilometres past the area of interest. Testing that a way
  *touches* the bbox is not enough; the geometry has to be clipped. Unclipped, the Shinjuku
  complex builds 6.6 km across instead of 1.5.

### 3.3 License — ODbL, share-alike

This is the one to think about carefully.

- **Rendered images / video are "Produced Work"** — attribution required, no share-alike.
- **Our generated `.stn` geometry bundles are a Derived Database** — if distributed, ODbL
  applies to them.

Practical stance: keep OSM-derived chunks separable inside the bundle format (they already are,
being per-level chunks), tag their provenance in the manifest, and publish those chunks under
ODbL with the required attribution. Revisit if the project ever needs a different license.

Attribution: `© OpenStreetMap contributors`.

---

## 4. PLATEAU — 3D都市モデル

MLIT's national 3D city model. Free for any use including commercial.

- Portal: <https://www.mlit.go.jp/plateau/>
- Open data index: <https://www.mlit.go.jp/plateau/open-data/>
- Shinjuku Ward 2023: <https://www.geospatial.jp/ckan/dataset/plateau-13104-shinjuku-ku-2023>
- Tokyo 23 wards CityGML: <https://www.geospatial.jp/ckan/dataset/plateau-tokyo23ku>

### 4.1 What's in it for us

- **Underground mall model / 地下街モデル (LOD1, and LOD4 in the navigation use cases)** — this
  is a **primary geometry source**, not scenery. Subnade, Metro Promenade, 京王モール, 小田急
  エース and the 西口地下広場 are the corridors that make Shinjuku one connected volume instead
  of ten adjacent stations. Without them there is no complex to render. Ships in both CityGML
  and 3D Tiles.
- **Buildings** (LOD1/LOD2) — the surrounding city, drawn as faint wireframe context so the
  complex reads as *under* something.
- **Terrain** (LOD1) — ground surface, the x-ray "waterline".
- **City furniture, roads** — optional.

Relevant use cases that produced underground/indoor data worth mining:

- <https://www.mlit.go.jp/plateau/use-case/uc23-05/> — underground mall navigation
- <https://www.mlit.go.jp/plateau/use-case/uc24-13/> — same, v2.0
- <https://www.mlit.go.jp/plateau/use-case/bz25-05/> — combined above/below-ground pedestrian nav

### 4.2 Gotchas

- CityGML is GML/XML and verbose. We parse only what we need (`gml:posList` on
  `bldg:Building`, `dem:ReliefFeature`, underground features) with a streaming XML reader in
  `tools/`. Do **not** attempt a general CityGML importer.
- Latest releases dropped FBX; conversion goes through PLATEAU SDK / PLATEAU GIS Converter if
  a mesh format is ever needed. We don't need it — we read CityGML directly offline.
- Coordinates are JGD2011 lat/lon + orthometric height. Convert to our ENU frame; height datum
  differences vs. OSM-derived depths are a real source of misalignment — calibrate once,
  document the offset.
- **The malls and the station boxes interpenetrate.** PLATEAU models the commercial underground;
  OSM models the operators' boxes; the two overlap and abut in ways neither dataset describes.
  Reconciling those seams is real, hand-reviewed work in M1 — budget for it, and treat leftover
  interpenetration as a data bug rather than something to hide with transparency.

---

## 5. 国土数値情報 N02 — 鉄道データ (MLIT)

Nationwide rail line and station geometry. Not detailed enough for station interiors, but the
right source for **inter-station track centerlines** (so trains can run *between* stations, not
just within one) and for bootstrapping other cities later.

- Dataset: <https://nlftp.mlit.go.jp/ksj/gml/datalist/KsjTmplt-N02-v3_0.html>
- Download site: <https://nlftp.mlit.go.jp/ksj/>

Current vintage is **N02-25**, a single 14 MB nationwide zip at
`https://nlftp.mlit.go.jp/ksj/gml/data/N02/N02-25/N02-25_GML.zip` — no key, no form.

**It ships GeoJSON directly** (alongside Shapefile and GML, in both UTF-8 and Shift-JIS
variants), so no shapefile parser is needed anywhere in this project.

Verified contents: `N02-25_RailroadSection.geojson` holds **21,933 LineString features across
177 operators**, and `N02-25_Station.geojson` gives stations as **LineStrings along the
platform** — convenient, since that yields a stop point and a platform axis in one go.

Properties are opaque codes: `N02_003` is the line name, `N02_004` the operator. Both are
Japanese display strings, so the join to ODPT is by name and **fuzzy** — the Oedo Line is
`大江戸線` / `東京都` in N02 (89 segments) versus `odpt.Railway:Toei.Oedo` /
`odpt.Operator:Toei` in ODPT. Budget for a hand-maintained override table.

2D only. Attribution required.

### 5.1 Other KSJ datasets, and their versioning trap

MLIT versions each dataset by **data vintage, not release counter**, and there is no
discoverable index — every URL has to be probed. These are verified working:

| Purpose | Dataset | URL shape |
| --- | --- | --- |
| Rail | `N02-25` | nationwide, one zip |
| Coastline | `C23-06` | **per prefecture** — `C23-06_13_GML.zip` |
| Rivers | `W05-08` | **per prefecture** |
| Lakes | `W09-05` | nationwide, one zip |

Two traps worth knowing before adding a dataset:

- **The versions are wildly out of step.** Rail is at `-25` while coastline is frozen at `-06`.
  Guessing a recent year 404s.
- **Per-prefecture archives are legitimately absent** where the feature does not occur: there is
  no `C23` coastline for landlocked Tochigi, Gunma, Saitama or Yamanashi. A fetcher must treat
  those 404s as "not applicable" and carry on, while still failing loudly on a genuinely missing
  nationwide archive. `tools/lib/ksj.ts` does exactly this.

---

## 5.5 Land and water — the network-view backdrop

At full zoom-out the rail network needs a ground to sit on, or it reads as lines floating in
void. A coarse land/water silhouette is enough; this is a background, not a map.

**Coast:** we use 国土数値情報 **C23 海岸線**
(<https://nlftp.mlit.go.jp/ksj/gml/datalist/KsjTmplt-C23.html>) — a few MB per prefecture, and
already in the KSJ fetcher. The 2006 vintage predates some Tokyo Bay landfill but is fine for a
simplified silhouette. The alternative, OSM land polygons
(<https://osmdata.openstreetmap.de/data/land-polygons.html>), is better maintained but is a
single ~700 MB global download for a background layer, which is not a good trade here. Revisit
if the coastline ever reads as visibly wrong.

**Rivers and lakes:** 国土数値情報 **W05 河川** and **W09 湖沼**. The Sumida, Arakawa and Tama
rivers do real work in making Tokyo legible from above; without them the landmass is a blob.

Simplify hard in the pipeline — Douglas-Peucker down to a few thousand vertices for the whole
Kanto view. Bake to a single static chunk; none of this ever streams or changes.

## 5.6 Network-scale rail geometry

The zoomed-out view wants **every** line, not just the ones we have complexes for. N02 (§5)
covers all of Japan with no key and no approval, so this is available immediately. Colour lines
from `odpt:Railway`'s `odpt:color` where we have the operator, and fall back to an operator
default elsewhere.

Match N02 line records to ODPT railways by operator + line name, with a hand-maintained
override table for the mismatches — this join is fuzzy and will need eyes on it.

## 5.6.1 Synthetic services for the lines we cannot license

The Kanto window holds **147 rail lines with three or more stations** (2,339 stations), covering
every operator of interest: JR East (36 lines), Seibu (10), Tokyo Metro (10), Tobu (10), Tokyu
(9), Keisei (7), Toei (6), Keikyu (5), Keio (4), Odakyu (3), plus Yokohama, Sotetsu, Tsukuba
Express, Yurikamome, Rinkai and the rest.

ODPT serves timetables for **6** of them. The other 141 are drawn with **fabricated** schedules —
a plausible regular service — because track with nothing on it reads as "no service" rather than
"no data", which is the more misleading of the two errors.

Line colours for those 141 come from a per-operator table, not per-line liveries: a line-accurate
palette would need a source we do not have, and inventing one would look more authoritative than
it deserves.

See docs/architecture.md §6.3.5 for why the generator is stored rather than its output.

### N02 line records are corridors, not services

This is the trap that produced two visible artefacts, and it is worth stating plainly:
**an N02 `(operator, line)` record is a stretch of track, not a running service.** JR's trunk
routes bundle several parallel alignments under one name, and the record runs the length of the
country regardless of where you are looking.

- **東北線 reaches Aomori** — 478 km. Unclipped, its fabricated trip took 9.5 hours, so nearly
  every departure was simultaneously in service and one corridor carried hundreds of trains
  while its neighbours carried a dozen. Fixed by clipping both track and stations to the view
  before building the route.
- **Parallel alignments scramble the recovered running order.** The graph sweep interleaved
  stations from opposite ends of 東北線 — `…御徒町, 与野, 秋葉原, さいたま新都心, 神田…` — and
  closed with a 97 km straight hop across Tokyo that drew as a line which does not exist.

A third consequence: **N02 does not say whether a line is a ring.** The Disney Resort Line is a
circular monorail, and nothing in the data marks it as one — it has to be recovered from the
track graph. See docs/architecture.md §6.1.

Clipping fixes the first outright. For the second there is no reliable automatic repair, so the
builder **detects** it instead: a scrambled order always leaves one hop far larger than the rest,
so any line whose largest station hop exceeds six times its median is demoted to **track only** —
geometry drawn, no trains, and it says so in the legend. Three lines currently fail that check
(東北線, 東海道線, 成田線), and the build prints them by name rather than passing silently.

## 5.6.1a Track height comes from OSM, not N02

N02 is two-dimensional. The only open source that says how deep a line runs is OSM's `level`
tagging inside a mapped complex, which is why trains only find their platforms where a complex
has been fetched. Two traps, both of which produced plausible-looking wrong answers:

- **A line's rails and its platform can be tagged at different levels.** At Shinjuku the Oedo
  Line's rail ways are level −4 and its platform is level −7 — 16 m apart. The platform is where
  a train stops, so it has to win.
- **`stop_area` names carry the line in parentheses** — 新宿 (都営地下鉄大江戸線) — which is the
  only way to attribute a platform to a line, and is stripped by any normaliser that discards
  parenthesised text.

## 5.6.2 What no source gives us: train formations

Neither ODPT's key-free subset nor N02 says how many carriages a train has, or how long they
are. `src/transit/consist.ts` holds a small reviewed table (Oedo 8 × 16.5 m linear-motor stock,
Marunouchi 6 × 18 m, Mita 6 × 20 m, the Arakawa tram 1 × 13 m, Shinkansen 16 × 25 m) with
standard commuter stock as the default.

These are **estimates**, and deliberately the ordinary service formation rather than the longest
a line can run — Tokyo lines vary formation by time of day and service type, and the common case
is closer to what the viewer shows. Getting one wrong changes a train's appearance, never its
position: that still comes from the timetable.

## 5.7 Synthetic fixtures

`tools/make-fixture.ts` generates **ODPT-shaped JSON-LD** for a fake operator, byte-compatible
with §2's classes, so the ingest path is identical and swapping in real data is a directory
change. Now that §2.0 gives us real Toei records, model the fixture directly on them rather
than inventing a shape.

Three jobs it does, all of which persist after the real key arrives:

1. **Stand in for operators we cannot license.** If JR East stays Challenge-limited, a synthetic
   JR keeps the Shinjuku complex visually complete and clearly marked as fabricated.
2. **Deterministic tests and golden screenshots.** Real timetables get reissued; fixtures don't.
3. **Exercise cases real data is thin on** — a terminal reversal, a through-run across
   operators, a delayed train.

Generate against **real geometry** (N02 line shapes, real station coordinates) with **synthetic
times** (e.g. a train every 3 minutes, plausible run and dwell durations). That way only the
schedule is invented and the picture is nearly right.

**Every synthetic record must be visibly marked** — prefix IDs with `odpt.Operator:FIXTURE-`,
and have the UI badge fabricated lines. This viewer will look authoritative; nothing invented
should ever be mistaken for published data.

## 6. Japanese public holidays

Needed to pick `Weekday` vs `SaturdayHoliday`.

- 内閣府 (Cabinet Office) `syukujitsu.csv`: <https://www8.cao.go.jp/chosei/shukujitsu/syukujitsu.csv>

Vendor this into the repo as a small generated TS table; it changes about once a year. Note the
CSV is Shift-JIS.

---

## 7. Local data layout

```
data/
  raw/                    # gitignored — fetched, reproducible
    odpt/<operator>/<class>.json
    osm/<complex>.json
    plateau/…
    n02/…
  curated/                # hand-authored, reviewed, committed
    complexes.json        # THE SPINE: complexes → sub-areas → ODPT station IDs → connections
    levels.json           # (complex, sub-area) → metres, WITH SOURCE CITATIONS
    patches/<complex>.json  # geometry fixes where OSM/PLATEAU are wrong or missing
    aliases.json          # name synonyms for search (kana/romaji/EN), per complex and station
```

`complexes.json` sketch:

```jsonc
{
  "id": "shinjuku",
  "title": { "ja": "新宿駅", "en": "Shinjuku Station" },
  "subAreas": [
    { "id": "jr",         "operator": "odpt.Operator:JR-East",
      "stations": ["odpt.Station:JR-East.Yamanote.Shinjuku", "…"] },
    { "id": "toei-oedo",  "operator": "odpt.Operator:Toei",
      "stations": ["odpt.Station:Toei.Oedo.Shinjuku"] },
    { "id": "toei-oedo-nishiguchi", "operator": "odpt.Operator:Toei",
      "stations": ["odpt.Station:Toei.Oedo.ShinjukuNishiguchi"] },   // same operator, second station
    { "id": "subnade",    "kind": "mall", "operator": null },
    { "id": "metro-promenade", "kind": "passage", "operator": null }
  ],
  "connections": [
    { "from": "subnade", "to": "seibu-shinjuku", "kind": "underground" },
    { "from": "metro-promenade", "to": "shinjuku-sanchome", "kind": "underground" }
  ]
}
```

`levels.json` entries carry a `source` field. A depth without a citation is a bug.
