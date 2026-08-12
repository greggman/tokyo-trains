/**
 * Build a per-railway route polyline from N02 segments and ODPT station order.
 *
 * N02 ships a line as unordered fragments, so a route is recovered by treating
 * the fragments as a graph and finding the shortest path between consecutive
 * stations. That handles loops, branches and reversals without special cases —
 * which matters here because the Oedo Line is a loop with a tail, not a chain.
 */

export interface RouteStation {
  id: string;
  /** Arc length along the route, metres. */
  arc: number;
  /** How far the published station coordinate sat from the track, metres. */
  snapError: number;
}

export interface Route {
  /** Interleaved ENU x,z. */
  points: Float32Array;
  /** True when the route was closed back to its first station. */
  isLoop: boolean;
  /** Cumulative arc length per point, metres. */
  arcs: Float32Array;
  stations: RouteStation[];
  lengthM: number;
  /** Station pairs no path could be found for; the route jumps straight across. */
  gaps: Array<[string, string]>;
}

export interface RouteOptions {
  /**
   * Shift the finished route sideways by this many metres.
   *
   * For a service sharing a corridor with another. N02 does record the parallel
   * tracks, but files them all under one line name with nothing saying which
   * service uses which, and they are not continuous — so routing the second
   * service onto "the other alignment" makes it hop on and off, drawing a line
   * that lies on top of the first for a while, bulges away, and crosses back.
   * Riders expect two lines running side by side, the way the platforms are.
   *
   * Real track centres in these corridors are 10-20 m apart, so a small offset
   * from the shared centreline is both what that looks like and closer to the
   * truth than either stacking them or weaving them.
   */
  offsetM?: number;
  /**
   * Points the route must pass through, on the leg after station `afterIndex`.
   *
   * For where the service does not take the shortest way between two stops. The
   * Yurikamome descends from the Rainbow Bridge on a spiral: N02 records it, as
   * a closed loop just south of Shibaura-futo, but the loop is an incline: it
   * climbs to bridge deck height and crosses over the track it left, which a
   * plan-view dataset cannot say. Flattened, the crossing welds into one node,
   * and the shortest path reaches it and leaves it without ever going round.
   * A point on the loop forces it.
   */
  via?: Array<{afterIndex: number; x: number; z: number}>;
}

/** Quantisation for merging coincident fragment endpoints, in metres. */
const WELD = 1.0;

/**
 * A position, quantised the way the graph welds nodes.
 *
 * Node numbers are internal to one graph and every route builds its own, so a
 * position is how one route names a piece of track to another.
 */
export const nodeKey = (x: number, z: number) =>
  `${Math.round(x / WELD)},${Math.round(z / WELD)}`;

interface Graph {
  xs: number[];
  zs: number[];
  adjacency: Map<number, Array<{to: number; w: number}>>;
}

function buildGraph(segments: Float32Array[]): Graph {
  const index = new Map<string, number>();
  const xs: number[] = [];
  const zs: number[] = [];
  const adjacency = new Map<number, Array<{to: number; w: number}>>();

  const nodeAt = (x: number, z: number): number => {
    const key = nodeKey(x, z);
    let id = index.get(key);
    if (id === undefined) {
      id = xs.length;
      index.set(key, id);
      xs.push(x);
      zs.push(z);
      adjacency.set(id, []);
    }
    return id;
  };

  for (const seg of segments) {
    let prev = nodeAt(seg[0]!, seg[1]!);
    for (let i = 2; i < seg.length; i += 2) {
      const cur = nodeAt(seg[i]!, seg[i + 1]!);
      if (cur === prev) continue;
      const w = Math.hypot(xs[cur]! - xs[prev]!, zs[cur]! - zs[prev]!);
      adjacency.get(prev)!.push({to: cur, w});
      adjacency.get(cur)!.push({to: prev, w});
      prev = cur;
    }
  }

  return {xs, zs, adjacency};
}

function nearestNode(
  g: Graph,
  x: number,
  z: number,
): {node: number; dist: number} {
  let best = -1;
  let bestSq = Infinity;
  for (let i = 0; i < g.xs.length; i++) {
    const dx = g.xs[i]! - x;
    const dz = g.zs[i]! - z;
    const d = dx * dx + dz * dz;
    if (d < bestSq) {
      bestSq = d;
      best = i;
    }
  }
  return {node: best, dist: Math.sqrt(bestSq)};
}

/** How far from its published coordinate a station may be re-snapped, metres. */
const SNAP_RADIUS_M = 300;
/** Most candidate nodes considered per station. */
const MAX_CANDIDATES = 10;
/**
 * Candidates must be this far apart, metres.
 *
 * Without it the ten nearest nodes are ten consecutive nodes of the same
 * alignment, and the choice below has nothing to choose between. The point is to
 * offer one candidate per *corridor*, and at a JR trunk station the parallel
 * corridors are only tens of metres apart.
 */
const CANDIDATE_SPACING_M = 20;
/**
 * Metres of track a metre of extra snap error has to save to be worth taking.
 *
 * Low enough that a station will move 100 m to avoid a 300 m detour, high enough
 * that it will not wander off a correct alignment for a marginal saving.
 */
const SNAP_WEIGHT = 3;
/**
 * Charged for a leg with no path at all, so that a chain which stays connected
 * always beats one that does not, whatever the distances involved.
 */
const DISCONNECTED_PENALTY_M = 1e6;

function candidateNodes(
  g: Graph,
  x: number,
  z: number,
): Array<{node: number; dist: number}> {
  const near: Array<{node: number; dist: number}> = [];
  let best = -1;
  let bestDist = Infinity;
  for (let i = 0; i < g.xs.length; i++) {
    const d = Math.hypot(g.xs[i]! - x, g.zs[i]! - z);
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
    if (d <= SNAP_RADIUS_M) near.push({node: i, dist: d});
  }
  if (best < 0) return [];
  near.sort((a, b) => a.dist - b.dist);

  const picked: Array<{node: number; dist: number}> = [];
  for (const c of near) {
    if (picked.length >= MAX_CANDIDATES) break;
    const crowded = picked.some(
      p =>
        Math.hypot(
          g.xs[p.node]! - g.xs[c.node]!,
          g.zs[p.node]! - g.zs[c.node]!,
        ) < CANDIDATE_SPACING_M,
    );
    if (!crowded) picked.push(c);
  }
  // A station well off the end of the track has nothing inside the radius.
  return picked.length > 0 ? picked : [{node: best, dist: bestDist}];
}

/**
 * Choose every station's node together rather than each one independently.
 *
 * Snapping each station to its nearest node is wrong wherever a line is really a
 * bundle of parallel alignments, which on the JR trunk lines is most of central
 * Tokyo: N02 records the Yamanote, Keihin-Tohoku and Tokaido tracks separately
 * and consecutive stations land on different ones. The shortest path then has to
 * hop between corridors, and where the crossover lies behind the station it does
 * so by running past it and coming back — a visible reversal at Shinagawa, and
 * another between Shimbashi and Yurakucho.
 *
 * So pick the chain of nodes minimising total path length plus a penalty on snap
 * error. Staying on one alignment is much shorter than weaving between two, so
 * the cheap chain is the one that picks a corridor and keeps to it. This is the
 * usual map-matching formulation, minus the probabilities.
 */
function snapStations(
  g: Graph,
  stations: Array<{x: number; z: number}>,
): Array<{node: number; dist: number}> {
  const candidates = stations.map(s => candidateNodes(g, s.x, s.z));
  if (candidates.some(c => c.length === 0)) return [];

  const snapCost = (c: {node: number; dist: number}) => SNAP_WEIGHT * c.dist;

  // cost[j] is the cheapest chain ending at candidate j of the current station.
  let cost = candidates[0]!.map(snapCost);
  const back: Int32Array[] = [];

  for (let i = 1; i < candidates.length; i++) {
    const prev = candidates[i - 1]!;
    const cur = candidates[i]!;
    const targets = cur.map(c => c.node);
    const legs = prev.map(c => dijkstra(g, c.node, targets).dist);

    const next = new Float64Array(cur.length).fill(Infinity);
    const from = new Int32Array(cur.length).fill(-1);
    for (let j = 0; j < cur.length; j++) {
      for (let p = 0; p < prev.length; p++) {
        const leg = legs[p]![cur[j]!.node]!;
        const total =
          cost[p]! +
          (Number.isFinite(leg) ? leg : DISCONNECTED_PENALTY_M) +
          snapCost(cur[j]!);
        if (total < next[j]!) {
          next[j] = total;
          from[j] = p;
        }
      }
    }
    back.push(from);
    cost = [...next];
  }

  let j = 0;
  for (let k = 1; k < cost.length; k++) if (cost[k]! < cost[j]!) j = k;

  const chain = new Array<{node: number; dist: number}>(candidates.length);
  for (let i = candidates.length - 1; i >= 0; i--) {
    chain[i] = candidates[i]![j]!;
    if (i > 0) j = back[i - 1]![j]!;
  }
  return chain;
}

/**
 * Dijkstra with a binary heap. Route graphs are small (a few thousand nodes) but
 * this runs once per station pair, so a linear scan would be needlessly quadratic.
 */
const edgeKey = (a: number, b: number) => (a < b ? `${a}:${b}` : `${b}:${a}`);

function dijkstra(
  g: Graph,
  from: number,
  targets?: number[],
  blocked?: Set<string>,
): {dist: Float64Array; prev: Int32Array} {
  const n = g.xs.length;
  const dist = new Float64Array(n).fill(Infinity);
  const prev = new Int32Array(n).fill(-1);
  dist[from] = 0;

  const heap: Array<[number, number]> = [[0, from]];
  const push = (d: number, node: number) => {
    heap.push([d, node]);
    let i = heap.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (heap[parent]![0] <= heap[i]![0]) break;
      [heap[parent], heap[i]] = [heap[i]!, heap[parent]!];
      i = parent;
    }
  };
  const pop = (): [number, number] | undefined => {
    if (heap.length === 0) return undefined;
    const top = heap[0]!;
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let small = i;
        if (l < heap.length && heap[l]![0] < heap[small]![0]) small = l;
        if (r < heap.length && heap[r]![0] < heap[small]![0]) small = r;
        if (small === i) break;
        [heap[small], heap[i]] = [heap[i]!, heap[small]!];
        i = small;
      }
    }
    return top;
  };

  // Stop as soon as every node we were asked about is settled. Without a target
  // list this runs the graph to exhaustion, which is what the joint snap below
  // wants when it needs distances to a whole row of candidates at once.
  const wanted = targets ? new Set(targets) : null;
  let remaining = wanted ? wanted.size : -1;
  const done = new Uint8Array(n);
  for (;;) {
    const top = pop();
    if (!top) break;
    const [d, u] = top;
    if (done[u]) continue;
    done[u] = 1;
    if (wanted?.has(u) && --remaining === 0) break;
    for (const {to: v, w} of g.adjacency.get(u) ?? []) {
      if (blocked?.has(edgeKey(u, v))) continue;
      const nd = d + w;
      if (nd < dist[v]!) {
        dist[v] = nd;
        prev[v] = u;
        push(nd, v);
      }
    }
  }

  return {dist, prev};
}

function shortestPath(
  g: Graph,
  from: number,
  to: number,
  blocked?: Set<string>,
): number[] | null {
  const {dist, prev} = dijkstra(g, from, [to], blocked);
  if (dist[to] === Infinity) return null;
  const path: number[] = [];
  for (let at = to; at !== -1; at = prev[at]!) path.push(at);
  return path.reverse();
}

/**
 * Order unordered stations along a line.
 *
 * ODPT supplies `stationOrder` for the operators we have keys for; N02 does not,
 * so for every other line the order has to be recovered from geometry. Sorting by
 * straight-line distance fails on anything curved (the Yamanote loop, the Keio
 * line's dogleg), so this walks the track graph instead:
 *
 *   1. snap every station to the graph,
 *   2. from an arbitrary station, find the graph-farthest station — one end,
 *   3. re-run from that end and sort by graph distance.
 *
 * That is the standard double-sweep diameter trick. For a loop with no true ends
 * it produces an arbitrary but self-consistent starting point, which is all the
 * arc parameterisation needs.
 */
export function orderStationsAlongLine<T extends {x: number; z: number}>(
  segments: Float32Array[],
  stations: T[],
): T[] {
  if (stations.length < 3) return stations;
  const g = buildGraph(segments);
  if (g.xs.length === 0) return stations;

  const snapped = stations.map(s => ({
    station: s,
    node: nearestNode(g, s.x, s.z).node,
  }));

  // A ring has no ends, and the double sweep below assumes there are two. On a
  // cycle, sorting by distance from one station interleaves the stations either
  // side of it — the Disney Resort Line came out ordered so that consecutive
  // legs doubled back over each other, which then left no disjoint arc to close
  // the loop with. Walking the ring gives the true cyclic order directly.
  const cycle = traverseCycle(g);
  if (cycle) {
    const position = new Map<number, number>();
    cycle.forEach((node, i) => position.set(node, i));
    return [...snapped]
      .sort((a, b) => (position.get(a.node) ?? 0) - (position.get(b.node) ?? 0))
      .map(s => s.station);
  }

  const sweep = (from: number): Float64Array => distancesFrom(g, from);

  const first = snapped[0]!.node;
  let d = sweep(first);
  let end = snapped[0]!;
  let best = -1;
  for (const s of snapped) {
    const dist = d[s.node]!;
    if (Number.isFinite(dist) && dist > best) {
      best = dist;
      end = s;
    }
  }

  d = sweep(end.node);
  return [...snapped]
    .sort((a, b) => {
      const da = d[a.node]!;
      const db = d[b.node]!;
      // Unreachable stations sort last rather than poisoning the comparison.
      if (!Number.isFinite(da)) return 1;
      if (!Number.isFinite(db)) return -1;
      return da - db;
    })
    .map(s => s.station);
}

/**
 * If the graph is a single simple cycle, return its nodes in ring order.
 *
 * "Every node has exactly two neighbours, and one walk visits them all" is the
 * whole test — a closed line has no branches and no ends. Anything else (a line
 * with stubs, a branching network) returns null and falls back to the double
 * sweep, which is correct for those.
 */
function traverseCycle(g: Graph): number[] | null {
  const n = g.xs.length;
  if (n < 3) return null;

  for (let i = 0; i < n; i++) {
    if ((g.adjacency.get(i) ?? []).length !== 2) return null;
  }

  const order: number[] = [0];
  let previous = -1;
  let current = 0;
  for (let step = 0; step < n; step++) {
    const neighbours = g.adjacency.get(current) ?? [];
    const next = neighbours.find(e => e.to !== previous)?.to;
    if (next === undefined) return null;
    if (next === 0) {
      // Back at the start: a genuine ring only if it covered everything.
      return order.length === n ? order : null;
    }
    order.push(next);
    previous = current;
    current = next;
  }
  return null;
}

/** Dijkstra distances from one node to all others. */
function distancesFrom(g: Graph, from: number): Float64Array {
  const n = g.xs.length;
  const dist = new Float64Array(n).fill(Infinity);
  dist[from] = 0;
  const done = new Uint8Array(n);
  const heap: Array<[number, number]> = [[0, from]];

  while (heap.length > 0) {
    // Small graphs; a linear extract-min keeps this readable and is not the
    // bottleneck next to the per-line route building.
    let bestIndex = 0;
    for (let i = 1; i < heap.length; i++) {
      if (heap[i]![0] < heap[bestIndex]![0]) bestIndex = i;
    }
    const [dd, u] = heap.splice(bestIndex, 1)[0]!;
    if (done[u]) continue;
    done[u] = 1;
    for (const {to, w} of g.adjacency.get(u) ?? []) {
      const nd = dd + w;
      if (nd < dist[to]!) {
        dist[to] = nd;
        heap.push([nd, to]);
      }
    }
  }
  return dist;
}

/**
 * Close a route back to its first station when the track actually loops.
 *
 * A circular line has no ends, so the double-sweep ordering necessarily produces
 * an open chain and the ring is drawn with a bite out of it — the Disney Resort
 * Line came out as three quarters of a circle.
 *
 * The fix reuses machinery that already exists: append the first station again at
 * the end, at the full loop arc length. That is exactly the shape the Oedo Line
 * already has, where Tochomae appears twice, so nothing downstream needs to learn
 * about loops — the station resolver, the arc parameterisation and `poseAt` all
 * work unchanged.
 *
 * Closing is only accepted when the returning path is a *plausible extra hop*
 * rather than a shortcut across the map: comparable to the line's typical
 * station spacing, and a modest fraction of the route. Otherwise an open line
 * whose ends happen to be connected by some distant freight link would get a
 * long, stationless leg drawn through nothing.
 */
/**
 * The closing leg must be **edge-disjoint** from the route.
 *
 * A first attempt compared lengths, and it fired on branch lines: the graph is
 * undirected, so a path from the last station back to the first always exists —
 * it simply retraces the line. 西武有楽町線 and 竜ヶ崎線 both "closed" that way.
 *
 * Requiring the return path to use no edge the outbound route already used is the
 * actual question being asked — is there a cycle? — and needs no thresholds.
 */

/**
 * A corner sharper than this is not track, it is a kink in the data.
 *
 * Real curves are drawn as many vertices each turning a few degrees; nothing on
 * a running line turns 60 degrees between two consecutive points.
 */
const KINK_ANGLE_DEG = 60;
/**
 * ...but only if dropping the vertex barely moves the line.
 *
 * This is what separates a wobble from a feature. N02's Asakusa Line polyline
 * puts a vertex 12 m off the line between its neighbours just north of
 * Shimbashi, and because the segment after it is only 12 m long that 12 m
 * wobble arrives as an 84 degree corner — the line visibly turns a right angle
 * under Ginza. A genuine reversal, like the Tsurumi Line running out to a branch
 * terminus and back, displaces hundreds of metres and is left alone.
 */
const KINK_DEVIATION_M = 30;

/**
 * Drop vertices that turn a sharp corner without going anywhere, in place.
 *
 * Stations are never dropped: a station's arc is an index into this polyline,
 * and it should stay on the point it was snapped to.
 */
function smoothKinks(
  px: number[],
  pz: number[],
  arcs: number[],
  stations: RouteStation[],
  stationAt: number[],
): void {
  const keep = new Uint8Array(px.length);
  for (const i of stationAt) keep[i] = 1;

  // A place the route passes through twice is structure, not a wobble. It is
  // usually track crossing over itself — the Yurikamome's spiral climbs to
  // bridge height and passes above the line it left, which N02 records flat, so
  // the crossing welds into a single node. The route turns hard there, and the
  // chord across the turn is short, so it looks exactly like a kink; smoothing
  // it away detached the spiral from the line and hung it off two chords.
  const seen = new Map<string, number>();
  for (let i = 0; i < px.length; i++) {
    const k = nodeKey(px[i]!, pz[i]!);
    seen.set(k, (seen.get(k) ?? 0) + 1);
  }
  for (let i = 0; i < px.length; i++) {
    if (seen.get(nodeKey(px[i]!, pz[i]!))! > 1) keep[i] = 1;
  }

  const drop = new Uint8Array(px.length);
  let dropped = 0;
  // Removing one vertex can leave its neighbour the sharp one, so keep going
  // until a pass finds nothing.
  for (;;) {
    let found = 0;
    let prev = -1;
    for (let i = 0; i < px.length; i++) {
      if (drop[i]) continue;
      if (prev < 0) {
        prev = i;
        continue;
      }
      let next = -1;
      for (let j = i + 1; j < px.length; j++) {
        if (!drop[j]) {
          next = j;
          break;
        }
      }
      if (next < 0) break;
      if (!keep[i] && isKink(px, pz, prev, i, next)) {
        drop[i] = 1;
        found++;
        dropped++;
        // `prev` stays put: the next vertex is now measured against it.
      } else {
        prev = i;
      }
    }
    if (found === 0) break;
  }
  if (dropped === 0) return;

  const shift = new Int32Array(px.length);
  let w = 0;
  for (let i = 0; i < px.length; i++) {
    shift[i] = w;
    if (!drop[i]) {
      px[w] = px[i]!;
      pz[w] = pz[i]!;
      w++;
    }
  }
  px.length = w;
  pz.length = w;

  arcs.length = w;
  let total = 0;
  for (let i = 0; i < w; i++) {
    if (i > 0) total += Math.hypot(px[i]! - px[i - 1]!, pz[i]! - pz[i - 1]!);
    arcs[i] = total;
  }
  for (let s = 0; s < stations.length; s++) {
    stationAt[s] = shift[stationAt[s]!]!;
    stations[s]!.arc = arcs[stationAt[s]!]!;
  }
}

function isKink(
  px: number[],
  pz: number[],
  a: number,
  b: number,
  c: number,
): boolean {
  const ax = px[b]! - px[a]!;
  const az = pz[b]! - pz[a]!;
  const bx = px[c]! - px[b]!;
  const bz = pz[c]! - pz[b]!;
  const la = Math.hypot(ax, az);
  const lb = Math.hypot(bx, bz);
  if (la < 1e-6 || lb < 1e-6) return false;
  const cos = (ax * bx + az * bz) / (la * lb);
  if (cos > Math.cos((KINK_ANGLE_DEG * Math.PI) / 180)) return false;

  // How far the line moves if this vertex goes: b's distance from the chord a-c.
  const cx = px[c]! - px[a]!;
  const cz = pz[c]! - pz[a]!;
  const lc = Math.hypot(cx, cz);
  const dev = lc > 1e-6 ? Math.abs(cx * az - cz * ax) / lc : la;
  return dev < KINK_DEVIATION_M;
}

/** Shift every point perpendicular to the route, and re-measure. */
function offsetSideways(
  px: number[],
  pz: number[],
  arcs: number[],
  stations: RouteStation[],
  stationAt: number[],
  offsetM: number,
): void {
  const ox: number[] = [];
  const oz: number[] = [];
  for (let i = 0; i < px.length; i++) {
    // Central difference, so the offset follows the curve rather than stepping
    // at every vertex.
    const a = Math.max(0, i - 1);
    const b = Math.min(px.length - 1, i + 1);
    const tx = px[b]! - px[a]!;
    const tz = pz[b]! - pz[a]!;
    const l = Math.hypot(tx, tz);
    if (l < 1e-6) {
      ox.push(px[i]!);
      oz.push(pz[i]!);
      continue;
    }
    ox.push(px[i]! + (-tz / l) * offsetM);
    oz.push(pz[i]! + (tx / l) * offsetM);
  }
  let total = 0;
  for (let i = 0; i < px.length; i++) {
    px[i] = ox[i]!;
    pz[i] = oz[i]!;
    if (i > 0) total += Math.hypot(px[i]! - px[i - 1]!, pz[i]! - pz[i - 1]!);
    arcs[i] = total;
  }
  for (let s = 0; s < stations.length; s++) {
    stations[s]!.arc = arcs[stationAt[s]!]!;
  }
}

export function buildRoute(
  segments: Float32Array[],
  stations: Array<{id: string; x: number; z: number}>,
  options: RouteOptions = {},
): Route {
  const g = buildGraph(segments);
  const gaps: Array<[string, string]> = [];

  const chain = snapStations(g, stations);
  const snapped = stations.map((s, i) => ({
    ...s,
    ...(chain[i] ?? nearestNode(g, s.x, s.z)),
  }));

  const px: number[] = [];
  const pz: number[] = [];
  const arcs: number[] = [];
  const out: RouteStation[] = [];
  /** Index into px of each entry in `out`, so smoothKinks can protect them. */
  const stationAt: number[] = [];
  const usedEdges = new Set<string>();
  let total = 0;

  const pushPoint = (x: number, z: number) => {
    if (px.length > 0) {
      const d = Math.hypot(x - px[px.length - 1]!, z - pz[pz.length - 1]!);
      if (d < 1e-6) return;
      total += d;
    }
    px.push(x);
    pz.push(z);
    arcs.push(total);
  };

  for (let i = 0; i < snapped.length; i++) {
    const s = snapped[i]!;
    if (i === 0) {
      pushPoint(g.xs[s.node]!, g.zs[s.node]!);
    } else {
      // Waypoints first, each an ordinary shortest path from the last one.
      //
      // Edges already used on this leg are blocked for the rest of it. Without
      // that, a via point out on a loop is reached and then left the way it was
      // reached, retracing instead of coming round — which is the whole thing
      // the via point was added to avoid. The block is dropped if it makes the
      // rest of the leg unreachable, since track that is genuinely a there-and
      // -back spur has no way round.
      let from = snapped[i - 1]!.node;
      let stranded = false;
      const legEdges = new Set<string>();
      for (const w of options.via ?? []) {
        if (w.afterIndex !== i - 1) continue;
        const node = nearestNode(g, w.x, w.z).node;
        const leg =
          shortestPath(g, from, node, legEdges) ?? shortestPath(g, from, node);
        if (!leg) {
          stranded = true;
          break;
        }
        for (let k = 1; k < leg.length; k++) {
          usedEdges.add(edgeKey(leg[k - 1]!, leg[k]!));
          legEdges.add(edgeKey(leg[k - 1]!, leg[k]!));
          pushPoint(g.xs[leg[k]!]!, g.zs[leg[k]!]!);
        }
        from = node;
      }
      const path = stranded
        ? null
        : legEdges.size > 0
          ? (shortestPath(g, from, s.node, legEdges) ??
            shortestPath(g, from, s.node))
          : shortestPath(g, from, s.node);
      if (path) {
        // Skip the first node: it is the previous station, already emitted.
        for (let k = 1; k < path.length; k++) {
          usedEdges.add(edgeKey(path[k - 1]!, path[k]!));
          pushPoint(g.xs[path[k]!]!, g.zs[path[k]!]!);
        }
      } else {
        // Disconnected fragments: jump straight there rather than dropping the
        // station, and record it so the build can report the damage.
        gaps.push([snapped[i - 1]!.id, s.id]);
        pushPoint(g.xs[s.node]!, g.zs[s.node]!);
      }
    }
    out.push({id: s.id, arc: total, snapError: s.dist});
    stationAt.push(px.length - 1);
  }

  // Close the ring if the track really loops. See loopClosureIsPlausible.
  let isLoop = false;
  const first = snapped[0];
  const last = snapped[snapped.length - 1];
  if (first && last && snapped.length >= 3 && first.node !== last.node) {
    const back = shortestPath(g, last.node, first.node, usedEdges);
    if (back && back.length > 1) {
      for (let k = 1; k < back.length; k++) {
        pushPoint(g.xs[back[k]!]!, g.zs[back[k]!]!);
      }
      // The first station again, now at the full loop length. Downstream this is
      // indistinguishable from any other repeated station — exactly the shape the
      // Oedo Line already has, where Tochomae appears twice.
      out.push({id: first.id, arc: total, snapError: first.dist});
      stationAt.push(px.length - 1);
      isLoop = true;
    }
  }

  smoothKinks(px, pz, arcs, out, stationAt);
  if (options.offsetM)
    offsetSideways(px, pz, arcs, out, stationAt, options.offsetM);

  const points = new Float32Array(px.length * 2);
  for (let i = 0; i < px.length; i++) {
    points[i * 2] = px[i]!;
    points[i * 2 + 1] = pz[i]!;
  }

  return {
    points,
    isLoop,
    arcs: Float32Array.from(arcs),
    stations: out,
    // Not `total`: smoothKinks re-measures after dropping vertices.
    lengthM: arcs[arcs.length - 1] ?? 0,
    gaps,
  };
}
