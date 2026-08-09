/**
 * Ear-clipping triangulation for simple polygons.
 *
 * OSM indoor areas and platforms are simple rings without holes, so this is all
 * we need — no constrained Delaunay, no library. Degenerate input (collinear,
 * self-touching) is common in real data, so the loop bails out rather than
 * spinning: producing fewer triangles beats hanging the build.
 */

const EPSILON = 1e-9;

function area2(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
): number {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function pointInTriangle(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
): boolean {
  const d1 = area2(px, py, ax, ay, bx, by);
  const d2 = area2(px, py, bx, by, cx, cy);
  const d3 = area2(px, py, cx, cy, ax, ay);
  const hasNeg = d1 < -EPSILON || d2 < -EPSILON || d3 < -EPSILON;
  const hasPos = d1 > EPSILON || d2 > EPSILON || d3 > EPSILON;
  return !(hasNeg && hasPos);
}

/** Signed area; positive means counter-clockwise. */
export function signedArea(points: Float64Array): number {
  let total = 0;
  const n = points.length / 2;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    total +=
      points[i * 2]! * points[j * 2 + 1]! - points[j * 2]! * points[i * 2 + 1]!;
  }
  return total / 2;
}

/**
 * @param points Interleaved xy of a closed ring, WITHOUT repeating the first
 *   point at the end.
 * @returns Triangle indices into the input ring.
 */
export function triangulate(points: Float64Array): Uint32Array {
  const n = points.length / 2;
  if (n < 3) return new Uint32Array(0);

  // Work counter-clockwise so a positive ear cross-product means convex.
  const indices: number[] = [];
  const ccw = signedArea(points) > 0;
  for (let i = 0; i < n; i++) indices.push(ccw ? i : n - 1 - i);

  const out: number[] = [];
  let guard = indices.length * indices.length;

  while (indices.length > 3 && guard-- > 0) {
    let clipped = false;

    for (let i = 0; i < indices.length; i++) {
      const ia = indices[(i + indices.length - 1) % indices.length]!;
      const ib = indices[i]!;
      const ic = indices[(i + 1) % indices.length]!;

      const ax = points[ia * 2]!;
      const ay = points[ia * 2 + 1]!;
      const bx = points[ib * 2]!;
      const by = points[ib * 2 + 1]!;
      const cx = points[ic * 2]!;
      const cy = points[ic * 2 + 1]!;

      if (area2(ax, ay, bx, by, cx, cy) <= EPSILON) continue; // reflex or flat

      let contains = false;
      for (const other of indices) {
        if (other === ia || other === ib || other === ic) continue;
        if (
          pointInTriangle(
            points[other * 2]!,
            points[other * 2 + 1]!,
            ax,
            ay,
            bx,
            by,
            cx,
            cy,
          )
        ) {
          contains = true;
          break;
        }
      }
      if (contains) continue;

      out.push(ia, ib, ic);
      indices.splice(i, 1);
      clipped = true;
      break;
    }

    // Nothing was an ear this pass: the ring is degenerate or self-touching.
    // Drop the sharpest vertex and carry on rather than looping forever.
    if (!clipped) indices.splice(1, 1);
  }

  if (indices.length === 3) out.push(indices[0]!, indices[1]!, indices[2]!);
  return Uint32Array.from(out);
}
