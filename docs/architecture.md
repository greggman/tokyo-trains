# Architecture

---

## 1. Repo layout

```
src/
  main.ts                 # bootstrap, frame loop
  core/
    math/                 # vec2/3/4, mat4, quat, doubles on CPU. No deps.
    geo.ts                # WGS84 -> ENU, world origin, camera-relative helpers
    time.ts               # service-day clock, calendar selection, holidays
    events.ts             # tiny typed emitter
  ui/
    app.ts                # clock, legend, toggles
    filter.ts             # the two-level legend filter rule, as a pure function
    labels.ts             # pooled DOM station labels
  render/
    api.ts                # what the app asks of a renderer; the backend seam
    create.ts             # WebGPU, falling back to WebGL2
    renderer.ts           # WebGPU backend
    renderer-gl.ts        # WebGL2 backend
    gl.ts                 # WebGL2 plumbing: compile, instanced VAO, uniforms
    gl-layout.ts          # instanced buffer layouts, checked against the GLSL by tests
    shaders/              # .wgsl, inlined at build time by esbuild's text loader
    shaders/gl/           # .glsl counterparts, one file per program
    text.ts               # SDF atlas + screen-space labels
  scene/
    complex.ts            # complex -> sub-areas -> elevation bands; the scene's organizing model
    scene.ts              # nodes, grouping, culling
    camera.ts             # orbit camera + critically damped spring
    controls/             # desktop pointer, touch gestures
    picking.ts
  assets/
    manifest.ts           # region/complex/sub-area/chunk manifest types
    basemap.ts            # land/water + all-lines network chunk (static, never streams)
    stn.ts                # .stn container reader
    streamer.ts           # priority queue, budget, eviction
    cache.ts              # IndexedDB, content-hash keyed
    worker/decode.ts
  transit/
    track.ts              # polyline + arc-length LUT + stop points
    timetable.ts          # compact binary timetable reader + indexes
    trains.ts             # pose(trainId, t) -> car transforms
    realtime.ts           # M5: odpt:Train blending
  ui/
    app.ts                # DOM overlay (plain DOM, no framework)
    clock.ts  search.ts  complexBrowser.ts  bandList.ts  inspector.ts

tools/                    # Node-side, offline
  fetch-odpt.ts  fetch-osm.ts  fetch-plateau.ts  fetch-n02.ts  fetch-basemap.ts
  make-fixture.ts         # ODPT-shaped synthetic data for unlicensed operators + tests
  build-basemap.ts        # coast/rivers/lakes + all N02 lines -> static network chunk
  build-complex.ts        # OSM + PLATEAU 地下街 + patches -> .stn bundle for one complex
  build-tracks.ts         # OSM/N02 -> track graph + stop points
  build-timetable.ts      # ODPT -> compact binary timetables
  build-manifest.ts
  lib/                    # citygml.ts, overpass.ts, extrude.ts, quantize.ts

data/                     # see docs/data-sources.md §7
public/assets/            # generated output, served
test/                     # unit tests + screenshot goldens
```

---

## 2. Coordinates and precision

- **World frame:** ENU metres about origin `35.6896 N, 139.7006 E` (Shinjuku Station).
- **Render frame:** Y-up right-handed — `x = East, y = Up, z = South` (i.e. `z = -North`).
- **CPU** keeps positions as `Float64Array`; the GPU gets absolute `Float32Array`.
  **There is no camera-relative rebasing, and measurement says there should not be.** This world
  is ~200 km across with the origin at its centre, so worst-case f32 resolution is 0.6 mm at
  Ikebukuro (a pixel is ~190 mm at complex zoom) and 13 mm at the far corner of the Kanto view
  (a pixel is ~93 m) — margins of 300x and 7000x. Rebasing would buy nothing and cost a
  coordinate system. The view-projection is built in f64 and narrowed on upload, so the
  large-value cancellation happens in double precision where it is exact.
  Revisit only if the world grows past a few thousand km or the origin moves off-centre.
- Vertex positions inside a chunk are quantized to `u16` in a per-chunk AABB and dequantized in
  the vertex shader. Halves memory and bandwidth; 16 bits over a 200 m chunk is 3 mm.
- The network tier stretches the world far past Tokyo — N02 covers all of Japan, ~1500 km end to
  end. Camera-relative rendering already handles that, and per-chunk quantization keeps precision
  local: a coarse basemap chunk spanning 50 km still resolves to under a metre in `u16`, which is
  far below a pixel at that zoom. Nothing special is needed, but don't "optimize" the basemap
  into one giant chunk — the per-chunk AABB is what keeps it accurate.

---

## 3. The x-ray renderer

The whole look lives in how transparency is resolved. A complex is hundreds of nested shells
across a dozen interlocking sub-areas, so sorting is hopeless — we need order independence.

### 3.0 Zoom tiers

One world, one camera, three representations cross-faded by camera distance (PLAN.md §2.4).
`tierBlend = smoothstep(farD, nearD, cameraDist)` is computed once per frame on the CPU and fed
to every pass as a uniform; no pass ever branches on a hard threshold.

| | Network (> ~8 km) | District (~8 km – 400 m) | Complex (< ~400 m) |
| --- | --- | --- | --- |
| Backdrop | land/water fill | fading out | off |
| Rail lines | all, full opacity | fading out | off (real track geometry instead) |
| Complexes | dot markers | far proxy hull + silhouette | full x-ray interior |
| Trains | instanced dots | short capsules | full multi-car |

Everything is in the same ENU metres, so this is purely a shading and instancing decision — no
separate projection, no separate scene. The network tier is nearly free: one static backdrop
chunk, one big line buffer, one instanced dot draw.

**Station areas.** Lines alone read as coloured spaghetti — you can see the connections but not
the things being connected. `build-timetable.ts` clusters every railway's stations by proximity
(320 m, grid-indexed so it is not quadratic over 2300 platforms) and the renderer draws each
cluster sized by how many distinct lines meet there, growing with the *square root* of the count
so Shibuya does not swamp the frame. Interchanges draw as rings and single-line stops as filled
ticks: a ring reads as "place", whereas another dot would just read as another train. Warm white,
so stations never compete with a line colour.

Sanity check on the clustering: the largest areas come out as 渋谷 and 池袋 (7 lines), then
横浜, 大宮, and 新宿 / 東京 / 大手町 / 北千住 (5). If that ordering ever changes, the radius or
the arc sampling has broken — which is exactly what the test asserts, rather than any absolute
count.

A cluster is also a first approximation of a *complex* (PLAN.md §2.1), though real membership is
walkable connectivity and still has to be authored by hand.

**Carriages.** Past ~1.6 km a train is drawn as a chain of boxes rather than a dot, because at
that range a 160 m formation spans several pixels and a single mark hides both its length and
which way it faces. Each carriage is sampled at *its own* arc length, so a formation articulates
through curves and noses into a platform instead of sliding rigidly; heading comes from a second
sample 4 m ahead rather than from the neighbouring car, which would leave the last one pointing
nowhere. Formation data is in `src/transit/consist.ts` and is **estimated** — neither ODPT's
key-free subset nor N02 carries it. Getting a car count wrong changes what a train looks like,
never where it is.

The range test is per train, not per camera: near a station some trains are metres away and
others kilometres, and they should not all switch representation together.

**Left-hand running.** A route is one polyline shared by both directions, so without an offset
an up-train and a down-train occupy the same metres and slide through each other. Each train
shifts 1.05 car widths to the **left of its own heading** — the side Japanese railways run on —
which separates the two directions onto their own tracks. Measured over 437 opposing pairs, the
closest approach is 4.8 m against a 2.9 m body.

The formation is **centred on the reported position**, not hung behind it: a five-car train sits
at -2, -1, 0, +1, +2 car pitches. A timetable gives one position per train and says nothing about
which end of the formation it describes, so the centre is the only unbiased reading — and it is
the one that makes two trains stopped at the same platform line up body-for-body rather than
sitting a whole train length apart.

Two things had to be right for that to hold:

- `TrainPose.direction` (+1/-1) is published by `poseAt`, because route arc is a single
  parameterisation shared by both directions. Without it the renderer takes the +arc tangent for
  everything and draws down-trains facing backwards with their carriages stretching ahead
  instead of trailing.
- The lateral offset is derived from a **direction-independent** tangent, then flipped by
  `direction` — not from a heading sampled ahead of travel. Those look equivalent and are not:
  about 0.08% of route vertices fold back on themselves (shortest-path stitching out along a
  stub and back), and a travel-relative sample degenerates there, handing both directions the
  same vector and cancelling the offset. Three pairs sat exactly on top of each other before
  this was reordered.

**Residual: 0.65% of opposing pairs still coincide, and no offset can fix them.** Where a route
folds, two arc positions map to the same physical point — one carriage at arc 31949 and another
at 31803 on 武蔵野線 are the same metre of track. Both trains are then genuinely travelling the
*same* direction there, so "left of travel" puts them on the same side. The real geometry is two
parallel tracks; the route models the out-and-back as one line traversed twice. Separating them
needs the route builder to emit real double track, not a wider offset. Measured over 919
opposing pairs: 6 coincide, closest approach elsewhere is 4.8 m against 2.9 m bodies.

**Carriages are the only solid geometry, and that has a cost.** They need real depth testing,
so the main pass carries a depth attachment — and WebGPU then requires *every* pipeline used in
that pass to declare a matching depth-stencil state. Omitting it on the translucent pipelines is
not a warning, it is a hard validation failure that renders nothing at all. `TRANSLUCENT_DEPTH`
in renderer.ts is that declaration: no test, no write, ordering still by draw order.

**Past the ends of a line, the route is extrapolated, not clamped.** Most of a formation standing
at a terminus lies beyond the last point of the polyline. Clamping piled those carriages onto one
vertex, which also collapsed the heading — taken from two samples that had become the same point —
and swung the tail of the train out sideways. `sampleRoute` now continues along the final segment's
direction, choosing the nearest *distinct* vertex so a repeated endpoint cannot give a zero-length
direction to follow. Height stays level past a terminus rather than sloping off into nothing.

Measured across 57,874 carriage-to-carriage joints: 21 bends beyond 90° remain (0.036%), every one
of them on a line containing a fold and none near a terminus.

**Carriages are rigid bodies.** Each car is placed by sampling the track half a body length either
way and spanning the **chord** between those two points, rather than by taking the tangent at its
midpoint. Through a curve the body then cuts the corner and the coupling gaps open on the outside,
which is what a real formation does; the tangent version left every car exactly parallel to the
track beneath it, so a curve read as a bent extrusion rather than a chain of straight boxes. See
`src/transit/carriage.ts`.

Worth knowing if you go to test this: on **constant** curvature the chord between two points
symmetric about the midpoint is exactly parallel to the tangent there, so a circular arc cannot
tell the two methods apart. Real routes are polylines, where all the curvature sits at vertices,
and that is where they differ.

The body also **pitches** with the track. `carriagePose` reports a gradient — rise per metre
travelled horizontally, signed by direction — and the shader builds a full orthonormal frame from
it: forward from the heading plus that gradient, right by crossing with world up (which keeps it
horizontal, so a carriage pitches without rolling), and up from those two. Before this the frame
had a hardcoded up-vector and every car stayed level, so the Ōedo Line's 38.5 m descent into
Shinjuku read as a staircase of flat boxes.

The gradient crosses to the GPU as a slope rather than a finished 3D heading. That was originally
required — vertical exaggeration lived in the shader, so a heading computed from true heights would
have left the body level while the track tipped four times as steeply — and it is kept now because
it is the smaller thing to send and the shader has to normalise anyway.

**Names exist in both languages, everywhere.** A place has two real names — 新宿 is what the signs
say, Shinjuku is what a visitor can pronounce — so the language is a setting, and the important
property is that it applies to *everything at once*. The first version toggled only the map labels,
which left a legend that was English for the six Toei lines (ODPT publishes titles for those) and
Japanese for the other 141, with rōmaji station names over the top: internally consistent nowhere.

English line and operator names come from OSM `name:en` / `operator:en`, matched to N02 by operator
first and then by name, because line names repeat across companies — both Toei and Seibu run a
新宿線, three companies run a 本線. That covers 127 of 147 lines; the rest are in
`data/curated/names-en.json`, mostly municipal subway lines that are genuinely numbered rather than
named (Yokohama's 1号線 and 3号線 are together the Blue Line, which no matcher will derive).
`labelJa` on the basemap styles covers the other direction. Tests assert both columns are complete,
so a half-translated panel fails the build rather than shipping.

**A complex is a walkable volume, and its extent is authored.** Five are modelled, and they are
very different shapes. Shinjuku sprawls across ten operators. Shibuya is a 42 m *stack*, from the
Ginza Line on a viaduct at +15 m down to Fukutoshin at −27.5 m, and two of its railways have no
platforms of their own — Hanzōmon shares an island with Tōkyū Den-en-toshi, Fukutoshin with Tōkyū
Tōyoko — so its sub-areas are keyed on the platform, not the operator. Tokyo is 2.4 km of
continuous underground walk: Ōtemachi → Tokyo → Nijūbashimae → Hibiya → Yūrakuchō → Ginza →
Higashi-Ginza, six named stations and fifteen platforms. Akasaka-Mitsuke joins four stations that
share no name at all — Akasaka-Mitsuke, Nagatachō, Kokkai-gijidōmae and Tameike-sannō — with Ginza
and Marunouchi stacked on two islands so that a change between two *lines* is a step sideways and a
change between the two *directions* of one line is a flight of stairs. Ikebukuro is the plain case:
eight sets of platforms, nothing shared, joined by one concourse under the JR tracks.

Getting them in needed three things OSM makes awkward:

- **Platforms mapped as multipolygon relations.** The tags sit on the relation and the member ways
  carry nothing, so JR Shibuya's islands were invisible. Ways now inherit from a multipolygon they
  bound.
- **Platforms with no `level` at all.** None of the JR, Tōbu or Seibu platforms at Ikebukuro carries
  one — they are all at grade and the mappers left it implicit — so the three biggest railways there
  contributed nothing. Track and platforms now default to ground; walls and corridors still do not,
  because for those a missing level means unmapped, and guessing would put an underground passage on
  the street.
- **Stop areas that list no ways.** Shibuya's JR stop area lists sixteen nodes and no ways, and the
  platforms carry no operator or name. An unclaimed platform is attributed to the nearest stop
  area's own nodes — but only for sub-areas the relations gave nothing, because proximity is weak
  evidence where stations stack, and letting it add to a served sub-area put Toei Shinjuku's
  platform in with Ōedo's.
- **Names that repeat.** Four stop areas at Tokyo are called 東京, and the operator does not
  separate them either, since JR East also runs Yūrakuchō and Shimbashi inside the same box. They
  are keyed on name *and* operator.

**Exclusions are as authored as inclusions**, and they have to be, because a box around a 2.4 km
network contains stations that network does not reach. Naming an excluded station's stop area drops
its platforms, and unattributed structure nearer to it than to any member goes with them —
Ginza-itchome sits between Ginza and Higashi-Ginza, so no bounding box can leave it out.

**Station areas.** Platforms cluster into one marker, which is what makes Shinjuku and Ikebukuro
announce themselves at network zoom. Two rules govern it:

- **Only same-named platforms merge**, within 700 m. Proximity alone is not enough: 西武新宿 (Seibu)
  and 新宿西口 (Toei Oedo) are 130 m apart, and 代々木 (JR) and 南新宿 (Odakyu) barely further — all
  four are different stations on different lines, and merging them put two stations under one dot
  and one label. A name is the operators' own answer to whether two platforms are one station, and
  it is the strongest signal in the data. Where they agree — 新宿 across seven lines — one dot is
  right; where they disagree, so are we. This also means an area carries exactly one name, and the
  label layer needs no de-duplication.
- Stations on the three lines whose running order we could not recover are placed from **raw N02
  station geometry**, not by arc along the route. Their arcs are meaningless, so sampling the route
  put every station of 東北線 within a few hundred metres of one another — 49 names including 上野
  and 品川 on one dot near 宇都宮. The ordering is broken; the positions are not.

**Track height.** Routes carry a `routeY` per point, so a train arrives at the platform the x-ray
draws rather than gliding over the station roof. N02 is flat — it says where a line runs, never
how deep — so the heights come from OSM inside mapped complexes (`tools/lib/track-depth.ts`).
Measured against the Shinjuku complex geometry:

| line at Shinjuku | train | platform |
| --- | --- | --- |
| Oedo 新宿 E-27 | −38.5 m | −38.5 m |
| Oedo 新宿西口 E-01 | −21.3 m | −22.0 m |
| Marunouchi M-08 | −11.0 m | −11.0 m |
| Keio | −15.1 m | −16.5 m |
| JR / Odakyu | 0.0 m | 0.0 m |

Three things this needed, each of which was wrong first:

- **Platforms outrank track.** OSM tags the Oedo Line's *rails* at Shinjuku as level −4 and its
  *platform* as level −7. A route follows the rail alignment, so nearest-hint always picked the
  rails and put trains 16 m above where they stop. Platform hints now win within range regardless
  of distance.
- **Exact line-name matches outrank prefixes.** 京王 is a prefix of 京王新, and the Keio Line and
  the Keio New Line sit 11 m apart at Shinjuku; substring matching put Keio trains on the New
  Line's platform. `matchDepthHints` prefers an exact normalised match and only falls back.
- **Height ramps back to the surface** over 900 m of arc once coverage runs out, so a train is
  visibly descending on approach instead of dropping through the floor.

Coverage is deliberately partial and evidence-led: under 5% of stops network-wide have a depth,
and a line sits at ground level unless something says otherwise. Overpass returns whole
relations, so neighbouring stations on a mapped line come along and get real levels too — a
bonus rather than a leak, but it is why the coverage test bounds a *proportion* rather than a
radius.

**Network-tier specifics**

- **Lines** reuse `lines.ts` — the same instanced screen-space-thickness quad expansion written
  for x-ray crease edges. They stay visible inside a complex rather than fading out: a line is
  what says which service a train belongs to. They also carry the same `routeY` their trains run
  at, so a subway line dives with its trains instead of hanging at ground level 38 m above them. Widths are in pixels, so lines stay legible at any zoom. Colour comes
  from `odpt:color` where we have the operator, else an operator default. Line geometry is N02,
  simplified per zoom level.
- **Trains** are one instanced draw of camera-facing quads; instance data is `(position, colour,
  size)` rewritten each frame from `pose()`. Even a few thousand trains is trivial.
- **Coverage honesty.** Lines whose timetables we don't hold are drawn dimmed and desaturated,
  and the legend says so. An empty line must never be mistakable for a line with no service.
- **Camera** relaxes its pitch clamp toward top-down as the tier blends out, but it is the same
  orbit camera with the same spring (§7).

**Vertical exaggeration: removed.** Complex geometry used to be stretched ×4 in the vertex shader,
because a complex ~1.5 km wide and ~60 m deep is a 25:1 aspect and at true scale the layering the
view exists to show collapsed into a plane. That turned out to be compensating for the wrong thing.
The layers were flat because the *geometry* was flat — corridors were centrelines, platforms were
outlines, stairs were drawn once per floor. Once those became tubes, slabs and flights, true
proportions read better than stretched ones, and the distortion and its UI toggle went with it.

### 3.1 Pass sequence

One pass, one depth buffer. The plan called for a depth prepass, weighted-blended OIT into
`rgba16float` + `r16float`, and a resolve; that was built, shipped, and then removed. See §3.2 for
why. What replaced it:

1. **Carriages** — the only opaque geometry in the scene. Instanced cubes, depth test *and* depth
   write. Drawn **first**, so everything after them can be occluded by them.
2. **Network lines** — instanced screen-space-width quads at real track height. Depth tested,
   depth write off: a carriage covers the rail it is standing on.
3. **Complex x-ray** — the same kind of quads, over the station's edge geometry, additively
   blended. Depth tested, depth write off.
4. **Station markers and train dots** — map *symbols* rather than objects in the scene, so they
   deliberately ignore depth. A marker that vanished inside the structure it marks would defeat
   its own purpose.

Note that a pipeline must declare a depth-stencil state even in order to *ignore* depth. WebGPU
rejects a pipeline whose attachment state does not match the pass's, and the first version of this
that omitted it on the translucent pipelines rendered nothing at all — a completely blank map with
no failed draw call anywhere, only a validation message.

No geometry shaders anywhere; WebGPU has none, and neither does WebGL2.

### 3.2 The x-ray material: edges, not shells

The complex is drawn as **lines**, and there are no surfaces in it at all.

The original design was translucent shells with a fresnel rim — grazing surfaces light up, face-on
surfaces nearly vanish — which is the standard way to get an x-ray look and does work on a single
object. It does not work on Shinjuku. There are 1659 `indoor=wall` ways stacked over eight levels;
blending that many planes averages them into a fog with no boundaries anywhere, and the passages —
the thing a station complex actually *is* — disappear into it completely. The fix is not a better
weighting function. Surfaces have no boundaries to begin with; edges are nothing but boundary.

So the extruder emits, per feature:

| Category | Drawn as |
| --- | --- |
| `wall` | its line at floor and at ceiling, tied by verticals every 6 m |
| `platform` | a **prism** where mapped as a footprint, a 5 m ribbon 1.1 m high where mapped as an edge |
| `footway` | a **tube** — both edges 1.8 m out, a ceiling at 2.4 m, tied and propped every 7 m |
| `steps` | a **flight** climbing between the two floors it joins, treads every 1.4 m |
| `floor` | outline on its floor |
| `rail` | the source line, which is what it is on the ground too |

Corridors and platforms carry width and height because in life they have them, and at Shinjuku that
is most of the information: a centreline says where you can walk but not whether this is a service
passage or the main east–west concourse.

**Only enclosed paths count as circulation.** `level` is not evidence of anything — every surface
feature in OSM defaults to level 0 — so accepting it dragged in 108 sidewalks, 63 pedestrian
crossings and 60 unroofed paths, including the painted crossing outside the east exit, which is
famous and is a piece of road. Being indoors, in a tunnel or under cover is evidence; being at
ground level is not.

**Stairs are the awkward case.** The flight from pavement to subway entrance is usually tagged
neither indoor nor tunnel, so requiring enclosure would sever every entrance from its concourse —
but exempting stairs entirely admitted the outdoor flight between Sakura Stage and Fukuras at
Shibuya, which is a piece of street. A stair is kept if it is enclosed *or* reaches a negative
level, which is what an entrance stair does and what a flight between two plazas does not; a
`bridge` is outdoors by definition and never kept. The cost is that an above-ground stair genuinely
inside a station but not tagged `indoor` is dropped with the street ones, because nothing in the
data separates them.

**A stairway is one object spanning two floors.** Emitting a way once per level in its `level` tag
laid the same flight flat on each of them, which is why stairs did not look like stairs. A flight is
now drawn once, ramping between its lowest and highest floor; `incline` says which way its own
direction climbs, and the 105 escalators (`conveying`) get no treads, so the two are
distinguishable.

**The bbox is a statement, and the model stops at it.** Runs used to carry one node of overshoot
past the boundary so a way reached the edge rather than stopping short. That pushed track and
passages up to 90 m beyond — close enough to Tochomae and Nishi-Shinjuku to present them as part of
Shinjuku, which is the one thing the boundary exists to deny. The complex also publishes
`memberStations`, taken from the curated sub-area list, and the label layer names nothing else
inside the footprint while the complex is the subject. Zoomed out, Tochomae is a station like any
other and gets its name back.

**Circulation is classified before rooms.** A way with `highway=footway` is a path, and `indoor=yes`
on it says the path is inside — not that it is a room. Testing `indoor` first put the 77 indoor
footways at Shinjuku, the largest circulation group there and the main concourses among them, into
the `floor` category, where they drew as faint outlines instead of passages.

Two rails and a ladder is enough for the eye to complete a wall without one being there, and the
gaps are exactly what lets you see the level below.

Three things fall out of this that are worth stating plainly, because they were the actual problems:

- **Sorting is fixed.** Additive lines commute, so there is nothing to sort and no accumulation
  targets — but more importantly, these lines *test depth*, so a carriage drawn before them
  occludes them. The old x-ray was resolved as a full-screen quad after the carriages and
  therefore had no way to be behind anything: trains were always in front, unconditionally.
- **Circulation is the subject.** Passages, stairs and entrances are drawn wide, bright and opaque;
  walls and floors are thin and faint. Weighting them equally is what buried the corridors before —
  1742 wall ways against 783 footways is not a fair fight.
- **The depth cue is measured against camera-to-subject distance**, not a fixed number of metres. A
  constant reference is wrong at both ends: standing on a platform it fades nothing, and looking at
  the whole complex it fades everything.

Emphasis by **sub-area** and by **elevation band in metres** (level indices are not comparable
across operators — PLAN.md §2.1) is still the intended primary readability tool and is not built
yet.

### 3.3 WebGL2 fallback deltas

Dropping OIT removed the hardest thing to port: there are no float render targets and no MRT left
to need `EXT_color_buffer_float`. What remains is one pass, instanced draws, and additive blending,
all of which are core WebGL2.

The one real gap is **storage buffers**, which WebGL2 does not have. Every shader here reads its
per-instance data from one — points, segments, styles, carriages. The port replaces them with
instanced vertex attributes, which both APIs support natively.

No compute (nothing needs it). No `r32uint` picking without an extra pass; encode IDs into RGBA8
instead when picking is built.

---

## 4. The `.stn` asset container

GLB-like, deliberately trivial to parse.

```
magic   "STN1"                       u32
version                              u32
jsonLen                              u32
json    <manifest, UTF-8>            jsonLen bytes, padded to 4
chunks  <raw binary, back to back>
```

Manifest sketch:

```jsonc
{
  "id": "shinjuku",                    // a COMPLEX, not a station
  "origin": [35.6896, 139.7006],       // ENU origin this bundle is relative to
  "bounds": [minX, minY, minZ, maxX, maxY, maxZ],
  "subAreas": [
    { "id": "toei-oedo", "operator": "odpt.Operator:Toei",
      "stations": ["odpt.Station:Toei.Oedo.Shinjuku"],
      "provenance": ["osm"],           // per-sub-area, for ODbL separability
      "bands": [ { "minM": -38.5, "maxM": -33.0, "label": "Oedo platform", "chunks": [0, 1] } ] },
    { "id": "subnade", "kind": "mall", "operator": null,
      "provenance": ["plateau"],
      "bands": [ { "minM": -7.0, "maxM": -3.5, "label": "Subnade", "chunks": [14] } ] }
  ],
  "chunks": [
    {
      "kind": "mesh",                  // mesh | lines | proxy
      "subArea": "toei-oedo",
      "category": "platform",
      "lod": 0,
      "aabb": [...],                   // for u16 dequantization AND culling
      "attrs": { "pos": {"off":0,"len":..,"fmt":"u16x3"},
                 "nrm": {"off":..,"len":..,"fmt":"snorm8x4"} },
      "index":  {"off":..,"len":..,"fmt":"u16"},
      "nodeId": 12                     // picking
    }
  ],
  "stopPoints": [ { "odptStation": "odpt.Station:Toei.Oedo.Shinjuku",
                    "track": 3, "s": 412.7, "direction": "odpt.RailDirection:Eastbound" } ],
  "tracks": [ { "id": 3, "chunk": 7, "lengthM": 980.2 } ],
  "links":  [ { "toComplex": "ikebukuro", "kind": "rail" } ]
}
```

Three things this shape buys us:

- **Sub-area is the first-class grouping**, so the streamer can fetch one operator's box without
  the rest — necessary, because Shinjuku does not fit in a single eager load.
- **Elevation bands are metres, not level indices**, since level numbering is not comparable
  across operators. `bands` is what the UI's level selector actually drives.
- **Provenance is per sub-area**, which is what keeps OSM-derived (ODbL) and PLATEAU-derived
  geometry separable inside one bundle — see [data-sources.md](data-sources.md) §3.3.

Chunks are individually addressable, so the streamer can fetch one band, one sub-area, or the
far-LOD proxy alone. Note that *passages within a complex are just sub-areas* — they are not
separate assets. `links` only records connections **between** complexes.

---

## 5. Streaming

Two levels of granularity, and **the inner one matters first**: Shinjuku alone is too big to
load eagerly, so streaming *within* a complex has to work before a second complex exists.

- **Manifest tree:** `region.json` → complex entries (id, bounds, centroid, proxy chunk URL) →
  per-complex `.stn` → per-sub-area → per-band → per-chunk byte ranges (HTTP Range requests,
  one file per complex).
- **Priority** = f(distance to camera, whether the sub-area or band is selected, LOD need). A
  simple max-heap re-scored on camera move; cancel in-flight requests that drop below the cut.
  Selection is a strong term: choosing "show me only Oedo" should prefetch that sub-area at full
  LOD immediately.
- **Budget:** hard caps on resident GPU bytes and in-flight requests. Eviction is LRU over
  chunks, never over the far proxy (proxies stay resident — they are tiny and prevent popping).
- **Decode in a worker:** fetch → verify → dequantize if needed → transfer `ArrayBuffer`s back.
  Buffer creation stays on the main thread.
- **Cache:** IndexedDB keyed by content hash from the manifest, so a rebuild invalidates cleanly.

---

## 6. Trains — position as a pure function

The design constraint: `pose(trainId, t)` with **no state**. Everything below serves that.

### 6.1 Track model

A `Track` is a polyline of ENU points plus a cumulative arc-length LUT. `at(s)` returns
position + tangent by binary search and lerp. A `StopPoint` binds an ODPT station ID and a
`railDirection` to an arc-length `s` on a specific track.

Building tracks: OSM `railway=rail|subway` ways give in-complex geometry with correct topology;
N02 `RailroadSection` gives the inter-station runs. N02 ships a line as unordered fragments, so
`tools/lib/route-graph.ts` welds their endpoints into a graph and runs Dijkstra between
consecutive stations. That handles loops, branches and reversals with no special cases, and the
resulting route lengths match published figures to ~0.5% (Oedo 40.6 km vs 40.7 published).

**A station can appear more than once in station order, and collapsing that is a real bug.**
The Oedo Line is a "6": it opens and closes at Tochomae, which therefore sits at both arc 0.0 km
and 28.4 km. Mapping the station id to a single arc turned the 0.8 km hop from
Shinjuku-nishiguchi into a 27.6 km leap. Resolve an id to the occurrence nearest the previous
stop — trains only ever move to an adjacent call, so nearest-to-previous is both correct and
sufficient, and needs no search.

**Ring lines need a different ordering entirely.** The double sweep below assumes a line has two
ends; a circular line has none, so sorting by distance from one station interleaves the stations
either side of it. The Disney Resort Line came out with consecutive legs doubling back over each
other, leaving no disjoint arc to close the ring with, and drew as three quarters of a circle.
`traverseCycle` handles it directly: if every node has exactly two neighbours and one walk visits
them all, the line is a ring and the walk *is* the running order.

Closing the ring then reuses machinery that already exists — the first station is appended again
at the full loop arc length, exactly the shape the Oedo Line already has where Tochomae appears
twice, so the station resolver, arc parameterisation and `poseAt` all work unchanged.

The closure test is **edge-disjointness**, not length. A first attempt compared the return path's
length against the typical station spacing and fired on branch lines: the graph is undirected, so
a path back to the start always exists — it simply retraces the line. 西武有楽町線 and 竜ヶ崎線
both "closed" that way. Requiring the return path to use no edge the outbound route already used
asks the actual question — is there a cycle? — and needs no thresholds.

**ODPT publishes `stationOrder`; N02 does not.** For the ~140 lines we have no key for, the
running order has to be recovered from geometry. Sorting by straight-line distance fails on
anything curved, so `orderStationsAlongLine` walks the track graph instead: snap every station
to it, find the graph-farthest station from an arbitrary one, then sort by graph distance from
that end — the standard double-sweep diameter trick. A loop with no true ends gets an arbitrary
but self-consistent start, which is all the arc parameterisation needs.

Station positions are currently snapped to the nearest route *vertex*, which costs up to 90 m of
error. That is sub-pixel at network zoom but **not good enough for M3**, where platform-level
placement needs the nearest point on the nearest segment, splitting the segment to insert it.

Bind stop points by **ODPT station ID**, never by name — a complex holds several stations
sharing the name "Shinjuku" across operators, and one operator (Toei Oedo) holds two
differently-named stations in it.

### 6.2 Timetable → runs

For each train, ingest its `trainTimetableObject[]` into:

```ts
type Run = {
  sStart: number; sEnd: number;   // arc length on trackId
  trackId: number;
  tDepart: number; tArrive: number;  // seconds since service-day start
};
type TrainSchedule = { runs: Run[]; dwells: Dwell[]; carCount: number; typeId: number };
```

Missing `arrivalTime` → synthesize as `nextDeparture - dwell(stationClass)`. **Toei does not
need this** — every intermediate stop publishes both arrival and departure (§2.2 of
data-sources). Keep the fallback for operators that turn out to be thinner.

**Minute-resolution schedules need repair before they are usable.** ODPT publishes HH:MM, which
is coarser than the events being described, and two failure modes follow:

- *Zero-duration runs.* The Arakawa tram covers 460 m hops in well under a minute, so a stop's
  arrival routinely equals the previous stop's departure — zero seconds to cover real distance.
  `build-timetable.ts` repairs this by letting the train depart earlier (eating its own dwell)
  and then arrive later (eating the next dwell), up to 60 s each. Dwell is the most likely part
  of a minute-rounded schedule to be fictional, so that is what gets spent. Left alone, ~1% of
  runs teleport.
- *Implausible average speeds.* ~0.3% of runs imply over 90 km/h on track limited to ~75. That
  is rounding, not error, and honouring the booked time matters more than capping the speed —
  see §6.3 on why the profile must not "fix" it by sprinting.

**Terminals.** Odakyu and Keio terminate at Shinjuku, so a train arrives, dwells (often several
minutes), then departs back the way it came as a *different train number*. Model this as two
schedules sharing a physical consist, joined by a `turnaround` record; the dwell is long and
visible, and reversal must flip car order, not spin the train 180° about its centre.

**Through-running.** Keio New Line trains continue onto the Toei Shinjuku Line, changing
operator mid-journey. `odpt:TrainTimetable` is per-railway, so `build-timetable.ts` stitches the
two records into one continuous `Run[]` across the boundary station — otherwise the train
vanishes at Shinjuku and a new one appears. Stitch on
`odpt:previousTrainTimetable`/`odpt:nextTrainTimetable` where published, else on train number
and time continuity.

### 6.3 Motion within a run

Linear interpolation looks wrong — trains visibly ease. Use a **trapezoidal speed profile**
fitted to `(distance, duration)`:

given `d = sEnd - sStart` and `T = tArrive - tDepart`, pick cruise speed `v` and accel `a` such
that `d = v*T - v²/a`. Solve for `v` with `a` clamped to a plausible 0.8–1.1 m/s². Deterministic,
closed-form, no integration — which is what makes scrubbing free.

**When no solution exists, fall back to constant speed, not a triangular profile.** A triangle
satisfies the schedule by peaking at *twice* the average, which turned minute-rounding artifacts
into 180 km/h trains on 75 km/h track. A train that cannot make its booked time is speed-limited,
not acceleration-limited, so running it flat and on time is the least wrong reading. This single
choice moved the measured maximum from 180 km/h to 100.

### 6.3.5 Network-tier positions

At the Network tier there is no track polyline for most lines — only station coordinates and
N02 line geometry. Same `pose()` signature, coarser track: project each station onto the N02
polyline once at build time to get its arc length, and the run interpolation is then identical.
The trapezoidal profile still applies; nobody can see the difference at 8 km, but reusing the
code path means there is exactly one implementation to get right.

Lines we have geometry for but no timetable get a **generated** service instead of being left
dead. Only Toei publishes timetables on the key-free endpoint, so 141 of the 147 Kanto lines
would otherwise show track with nothing on it, which reads as "no service" rather than "no data".

**Headway follows station spacing**, per line. A single figure for all of them gave a rural branch
the frequency of a subway: 水郡線 — 8.3 km between stops over 132 km, roughly hourly in reality —
carried 68 trains at once, more than the *real* Ōedo Line timetable puts on the map, and every long
JR line out of Tokyo looked the same. Spacing is the only signal N02 carries about how a line is
operated: stations 1 km apart mean a metro and metros run every few minutes; stations 8 km apart
mean a country line. Speed scales with it too, which matters twice over, because a slower trip
leaves more trains simultaneously in service. Anchored against published service — Ōedo 4 min at
1.1 km, Jōban ~20 min at 3.9 km, Suigun capped at 40 min at 8.3 km.

The known exception is the Shinkansen, which runs frequently despite 20 km+ spacing. Nothing in the
geometry distinguishes it, and it ends up sparser than reality — the safer direction for invented
service.

The generator is stored, not its output. A synthetic railway carries only
`{firstDepart, lastDepart, peakHeadway, offPeakHeadway, dwell, runSec[]}`, and trains are
enumerated at runtime. Three reasons, in order of importance:

1. **Honesty.** Fabricated services cannot be mistaken for measured ones by inspecting the
   asset — there is no invented stop table to mistake for a real one.
2. **Size.** Materialising them would add ~50,000 trains and ~800,000 stops to the bundle;
   the parameters cost a few kilobytes.
3. **Speed.** A regular service means "in service at t" is a contiguous slice of the departure
   list, so the active set is two binary searches per railway instead of a scan over 50,000
   trains. Measured: 60 fps with ~1,900 trains on screen.

Synthetic trains run through the same `profileDistance` and `sampleRoute` as published ones. If
they moved differently they would read as a separate class of object, and the only honest
difference is where the numbers came from. They are drawn lighter and thinner, and the legend
states the count and that the schedules are invented.

### 6.4 Cars

A train is `n` cars of length `L` with gap `g`. Car `i` centre sits at
`s - (i + 0.5) * (L + g)`. Each car is placed by evaluating the track at its own arc length, so
cars articulate around curves for free. Two bogie samples per car and a look-at between them
gives correct yaw/pitch on grades.

### 6.5 Which trains exist right now

Per railway × calendar, precompute an index sorted by `firstDeparture`. Active set at time `t`
= trains whose `[firstDeparture, lastArrival]` spans `t` — a binary search plus a short scan.
Filter further to trains whose route touches a loaded complex. Recomputed on clock change, cheap
enough to run every frame while scrubbing.

Sizing note: at rush hour a ten-operator complex has a lot of trains resident at once, and the
filter runs per railway. Keep the per-railway indexes separate so an operator whose data we
cannot license simply drops out of the loop.

### 6.6 Calendar

`date -> odpt:Calendar`: Saturday, Sunday, or a public holiday from the 内閣府 table →
`SaturdayHoliday`; otherwise `Weekday`. Operator-specific calendars override. The **service day
starts at 03:00** — 00:30 on Saturday runs Friday's timetable.

---

## 7. Camera

One camera model for desktop and mobile; the input layers differ, the motion code does not.

**State:** orbit target (double-precision world position), distance, yaw, pitch, fov. Both a
`current` and a `desired` copy.

**Smoothing:** critically damped exponential, frame-rate independent:

```ts
const k = 1 - Math.exp(-lambda * dt);   // lambda ~ 8..14
current += (desired - current) * k;
```

Applied to every scalar including `distance` and `fov`; yaw uses shortest-angle wrapping. This
gives the same lerp for user drags, inertia, and programmatic "fly to" — the last is
just setting `desired` and letting the spring run. No animation system, no tweens.

**Desktop:** LMB drag = pan, shift-drag (or RMB/middle) = orbit, wheel = dolly **toward the
cursor**. Pan-by-default matches how map applications behave, and this view is a map most of the
time; orbiting is the rarer intent.

**Dragging moves the map, not the camera.** The world point grabbed on pointer-down stays under
the cursor. This is exact rather than iterative: translating the orbit target translates the
whole camera, so the ground hit under a fixed screen position moves by the same vector, and one
correction lands it at any zoom or pitch. The earlier pixels-times-distance heuristic drifted
badly when pitched over, where the ground slid several times faster than the cursor.

**Zoom-to-cursor** intersects the cursor ray with the horizontal plane through the orbit target,
then pulls the target toward that anchor by the same factor the distance shrank, so the point
under the pointer stays under the pointer. `groundPointAt` builds the ray from the camera basis
rather than inverting the view-projection: fewer operations, no matrix inverse to maintain, and
it cannot drift out of step with `computeViewProj` because both derive from the same pose. It
reads `desired` rather than `current`, so a burst of wheel ticks composes into one motion instead
of each tick fighting wherever the spring happens to be.

**Touch** gets the same four degrees of freedom without a keyboard: one finger pans (anchored to
the grabbed point), two-finger pinch zooms (anchored between the fingers, exactly as the wheel
anchors at the cursor), two-finger twist rotates, and two-finger vertical drag tilts.

Three separate things suppress the browser's own response to that double tap, and all three are
needed: `touch-action: none` stops the page zooming, `user-select: none` on **every** element stops
the word selection — it inherits, but iOS applies selection per element and the loupe returns if
anything in the tree still allows it — and a `preventDefault` on the raw `touchstart`/`touchmove`
stops the magnifying loupe, which is raised from the touch stream and is not reachable from pointer
events at all.

**Double tap and slide** is the one-handed zoom, and it is a distinct gesture from a pan rather than
a mode: the first touch must be a genuine *tap* — under 250 ms and under 12 px of travel — so
letting go at the end of a pan cannot arm it, and the second touch must land within 300 ms and 40 px
of the first. It is touch-only. A mouse already has the wheel, and a double click that started
zooming on the next mouse move would be a nasty surprise. Like the wheel and the pinch, it anchors
at the point touched.

Panning stays on one finger so it cannot fight the two-finger gestures — an earlier version panned
from the two-finger centroid as well, which made every pinch drift. Tilt was missing entirely:
there was no way to change pitch on a phone, and an x-ray of a station complex is unreadable from
directly overhead.

These are event sequences against a live canvas, so they are verified by
`test/visual/gestures.js`, which dispatches real PointerEvents and asserts the axes stay
orthogonal — a 90° twist must produce π/2 of yaw and *zero* pitch, a vertical drag must produce
pitch and zero yaw and zero zoom.

**Constraints:** pitch clamped to avoid gimbal flip; distance clamped per loaded bounds; target
clamped to the region AABB expanded by a margin.

---

## 8. UI

Plain DOM overlay, no framework. A `<canvas>` plus absolutely-positioned panels.

- **Clock:** now / play-pause / rate (×1, ×10, ×60, ×600) / date picker / scrubber over the
  service day. Scrubbing calls `setTime` and nothing else — the whole scene is a function of it.
- **Search — two-tier, because the flat model gives a bad answer here.** Typing "Shinjuku"
  should surface *one* complex, then let you drill into its stations and platforms; returning
  ten sibling rows all called "Shinjuku Station" is exactly the confusion the complex model
  exists to remove. Normalized index built at load over complexes, stations and sub-areas —
  kanji, hiragana, katakana, romaji, English, aliases (新宿 / しんじゅく / Shinjuku / SJK).
  Normalize width (NFKC), fold kana, strip long vowels. Incremental substring + prefix scoring;
  a linear scan over a few thousand entries per keystroke is fine.
- **Clock:** shows a flashing red readout between 00:00 and 05:00, with a `»` button that jumps
  to the next 06:00. Between midnight and 05:00 the network is genuinely near-empty, which is
  indistinguishable from a broken viewer unless the clock says otherwise — so it says so, and
  offers the way out in the same place.
- **Line legend:** hovering a company pulses all its lines; hovering one line pulses that line.
  With 147 lines a legend is otherwise a list of names with no way to find what it names. The
  pulse widens as well as brightens: a single thin line among 147 is easy to miss if only its
  colour changes. Grouped by operator into collapsible `<details>` sections. 147 lines is far
  too many for a flat list and they cluster naturally by company; operators with published
  timetables open by default, the rest start collapsed so the panel stays a summary. Each line
  is tagged `invented` or `track only` where that applies.
- **Sub-area list:** the ten operators plus the malls, each togglable — the "who owns this"
  filter.
- **Elevation band list:** depth-labelled bands **in metres** spanning the whole complex, not
  per-operator level numbers (§3.2). Click to emphasize.
- **Inspector:** on picking a train — line, type, destination, next stop, delay if realtime; on
  picking structure — sub-area, operator, elevation, data provenance.

---

## 8.5 Typed arrays and the GPU

TypeScript 5.7 made typed arrays generic over their backing buffer, so a bare
`Float32Array` now means `Float32Array<ArrayBufferLike>` — which admits `SharedArrayBuffer` and
is therefore rejected by WebGPU's `writeBuffer`, whose parameter is `ArrayBufferView<ArrayBuffer>`.

`src/assets/stn.ts` exports `F32`/`U32`/`U16`/`U8` aliases pinned to `ArrayBuffer`, and every
type that reaches the GPU uses them. Two consequences worth remembering:

- `Float32Array.from(...)` is typed `ArrayBufferLike`. Construct by length and `set()` instead —
  `toF32`/`toU32` in `main.ts` do this.
- Declaring the alias on the variable (`const x: F32 = new Float32Array(n)`) is enough; the
  constructor overload for a length returns the concrete form.

Casting at each call site would have worked too, and would have had to be repeated forever. One
alias at the boundary is the same fix stated once.

## 9. Testing

- **Unit:** math, ENU projection, arc-length LUT, trapezoidal profile (assert continuity at run
  boundaries and monotonic `s`), calendar selection across holidays and the 03:00 boundary,
  `.stn` round-trip, through-run stitching across an operator boundary, terminal reversal.
- **Golden screenshots:** headless Chrome with WebGPU enabled, adapted from
  `~/src/webgpu-puppeteer`. Fixed camera poses × fixed timestamps → PNG diffs with a small
  tolerance. This catches renderer regressions that unit tests never will.
- **Data validation** in `tools/`, run over every complex at build time:
  - every `stopPoint` resolves to a real ODPT station **ID** (not name);
  - every ODPT station listed in `complexes.json` is claimed by exactly one sub-area, and every
    operator in §2.1 of PLAN.md is accounted for — this is the check that catches "we quietly
    dropped Keio New Line";
  - the complex is **connected**: the sub-area adjacency graph is a single component, so a
    missing passage fails the build instead of silently producing ten floating islands;
  - no two sub-areas' geometry interpenetrates beyond a tolerance;
  - every train's runs are monotonic in time and space;
  - every `levels.json` entry has a source citation.
