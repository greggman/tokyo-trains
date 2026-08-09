/**
 * Ramer-Douglas-Peucker simplification, iterative so a 40k-point coastline ring
 * cannot blow the stack.
 *
 * Tolerance is in the same units as the input. The basemap runs this after
 * projection, so tolerances are metres.
 */

/** Squared perpendicular distance from p to the segment ab. */
function segmentDistanceSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  let dx = bx - ax;
  let dy = by - ay;
  const lenSq = dx * dx + dy * dy;

  if (lenSq > 0) {
    const t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
    if (t > 1) {
      dx = px - bx;
      dy = py - by;
    } else if (t > 0) {
      dx = px - (ax + dx * t);
      dy = py - (ay + dy * t);
    } else {
      dx = px - ax;
      dy = py - ay;
    }
  } else {
    dx = px - ax;
    dy = py - ay;
  }

  return dx * dx + dy * dy;
}

/**
 * @param points Interleaved xy pairs.
 * @returns A new interleaved array, or the input if it is already minimal.
 */
export function simplify(
  points: Float32Array,
  tolerance: number,
): Float32Array {
  const n = points.length / 2;
  if (n < 3) return points;

  const tolSq = tolerance * tolerance;
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;

  // Explicit stack of index ranges still to examine.
  const stack: number[] = [0, n - 1];
  while (stack.length > 0) {
    const last = stack.pop()!;
    const first = stack.pop()!;
    if (last - first < 2) continue;

    const ax = points[first * 2]!;
    const ay = points[first * 2 + 1]!;
    const bx = points[last * 2]!;
    const by = points[last * 2 + 1]!;

    let worst = -1;
    let worstDistSq = tolSq;
    for (let i = first + 1; i < last; i++) {
      const d = segmentDistanceSq(
        points[i * 2]!,
        points[i * 2 + 1]!,
        ax,
        ay,
        bx,
        by,
      );
      if (d > worstDistSq) {
        worst = i;
        worstDistSq = d;
      }
    }

    if (worst > 0) {
      keep[worst] = 1;
      stack.push(first, worst, worst, last);
    }
  }

  let kept = 0;
  for (let i = 0; i < n; i++) kept += keep[i]!;
  if (kept === n) return points;

  const out = new Float32Array(kept * 2);
  let w = 0;
  for (let i = 0; i < n; i++) {
    if (!keep[i]) continue;
    out[w++] = points[i * 2]!;
    out[w++] = points[i * 2 + 1]!;
  }
  return out;
}
