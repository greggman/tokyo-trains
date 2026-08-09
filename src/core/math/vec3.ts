/**
 * Minimal 3-vector helpers over plain number triples.
 *
 * Everything takes an explicit `out` so hot paths can reuse storage; the CPU side
 * keeps positions in Float64Array (see core/geo.ts) and only narrows to f32 when
 * handing data to the GPU.
 */

export type Vec3 = [number, number, number] | Float64Array | Float32Array;

export function set(out: Vec3, x: number, y: number, z: number): Vec3 {
  out[0] = x;
  out[1] = y;
  out[2] = z;
  return out;
}

export function copy(out: Vec3, a: Vec3): Vec3 {
  return set(out, a[0]!, a[1]!, a[2]!);
}

export function add(out: Vec3, a: Vec3, b: Vec3): Vec3 {
  return set(out, a[0]! + b[0]!, a[1]! + b[1]!, a[2]! + b[2]!);
}

export function sub(out: Vec3, a: Vec3, b: Vec3): Vec3 {
  return set(out, a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);
}

export function scale(out: Vec3, a: Vec3, s: number): Vec3 {
  return set(out, a[0]! * s, a[1]! * s, a[2]! * s);
}

/** out = a + b * s — the workhorse for camera offsets. */
export function scaleAndAdd(out: Vec3, a: Vec3, b: Vec3, s: number): Vec3 {
  return set(out, a[0]! + b[0]! * s, a[1]! + b[1]! * s, a[2]! + b[2]! * s);
}

export function dot(a: Vec3, b: Vec3): number {
  return a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
}

export function cross(out: Vec3, a: Vec3, b: Vec3): Vec3 {
  const ax = a[0]!;
  const ay = a[1]!;
  const az = a[2]!;
  const bx = b[0]!;
  const by = b[1]!;
  const bz = b[2]!;
  return set(out, ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx);
}

export function length(a: Vec3): number {
  return Math.hypot(a[0]!, a[1]!, a[2]!);
}

export function distance(a: Vec3, b: Vec3): number {
  return Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);
}

export function normalize(out: Vec3, a: Vec3): Vec3 {
  const len = length(a);
  return len > 0 ? scale(out, a, 1 / len) : set(out, 0, 0, 0);
}

export function lerp(out: Vec3, a: Vec3, b: Vec3, t: number): Vec3 {
  return set(
    out,
    a[0]! + (b[0]! - a[0]!) * t,
    a[1]! + (b[1]! - a[1]!) * t,
    a[2]! + (b[2]! - a[2]!) * t,
  );
}

export function create(): Float64Array {
  return new Float64Array(3);
}
