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

/** Quantisation for merging coincident fragment endpoints, in metres. */
const WELD = 1.0;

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
    const key = `${Math.round(x / WELD)},${Math.round(z / WELD)}`;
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

/**
 * Dijkstra with a binary heap. Route graphs are small (a few thousand nodes) but
 * this runs once per station pair, so a linear scan would be needlessly quadratic.
 */
const edgeKey = (a: number, b: number) => (a < b ? `${a}:${b}` : `${b}:${a}`);

function shortestPath(
  g: Graph,
  from: number,
  to: number,
  blocked?: Set<string>,
): number[] | null {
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

  const done = new Uint8Array(n);
  for (;;) {
    const top = pop();
    if (!top) break;
    const [d, u] = top;
    if (done[u]) continue;
    done[u] = 1;
    if (u === to) break;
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

export function buildRoute(
  segments: Float32Array[],
  stations: Array<{id: string; x: number; z: number}>,
): Route {
  const g = buildGraph(segments);
  const gaps: Array<[string, string]> = [];

  const snapped = stations.map(s => ({
    ...s,
    ...nearestNode(g, s.x, s.z),
  }));

  const px: number[] = [];
  const pz: number[] = [];
  const arcs: number[] = [];
  const out: RouteStation[] = [];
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
      const path = shortestPath(g, snapped[i - 1]!.node, s.node);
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
      isLoop = true;
    }
  }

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
    lengthM: total,
    gaps,
  };
}
