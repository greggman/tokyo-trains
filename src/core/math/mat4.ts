/**
 * 4x4 matrices, column-major (same memory order as WGSL/GLSL expect).
 *
 * Projection helpers target WebGPU's clip space, whose depth range is [0, 1] —
 * not OpenGL's [-1, 1]. A WebGL2 backend must therefore adjust depth, not reuse
 * these matrices verbatim.
 */
import type {Vec3} from './vec3.ts';

export type Mat4 = Float64Array | Float32Array | number[];

export function create(): Float64Array {
  const m = new Float64Array(16);
  m[0] = 1;
  m[5] = 1;
  m[10] = 1;
  m[15] = 1;
  return m;
}

export function identity(out: Mat4): Mat4 {
  for (let i = 0; i < 16; i++) out[i] = 0;
  out[0] = 1;
  out[5] = 1;
  out[10] = 1;
  out[15] = 1;
  return out;
}

export function copy(out: Mat4, a: Mat4): Mat4 {
  for (let i = 0; i < 16; i++) out[i] = a[i]!;
  return out;
}

export function multiply(out: Mat4, a: Mat4, b: Mat4): Mat4 {
  // Read both operands first so out may alias either input.
  const a00 = a[0]!,
    a01 = a[1]!,
    a02 = a[2]!,
    a03 = a[3]!;
  const a10 = a[4]!,
    a11 = a[5]!,
    a12 = a[6]!,
    a13 = a[7]!;
  const a20 = a[8]!,
    a21 = a[9]!,
    a22 = a[10]!,
    a23 = a[11]!;
  const a30 = a[12]!,
    a31 = a[13]!,
    a32 = a[14]!,
    a33 = a[15]!;

  for (let i = 0; i < 4; i++) {
    const b0 = b[i * 4]!;
    const b1 = b[i * 4 + 1]!;
    const b2 = b[i * 4 + 2]!;
    const b3 = b[i * 4 + 3]!;
    out[i * 4] = b0 * a00 + b1 * a10 + b2 * a20 + b3 * a30;
    out[i * 4 + 1] = b0 * a01 + b1 * a11 + b2 * a21 + b3 * a31;
    out[i * 4 + 2] = b0 * a02 + b1 * a12 + b2 * a22 + b3 * a32;
    out[i * 4 + 3] = b0 * a03 + b1 * a13 + b2 * a23 + b3 * a33;
  }
  return out;
}

/**
 * Right-handed perspective with a [0, 1] depth range and an infinite far plane.
 *
 * Infinite-far avoids having to pick a far distance that suits both a 400 m
 * station interior and a 300 km network view. Reversed-Z would be better still
 * and is a candidate once the depth buffer starts mattering in M2.
 */
export function perspective(
  out: Mat4,
  fovY: number,
  aspect: number,
  near: number,
): Mat4 {
  const f = 1 / Math.tan(fovY / 2);
  for (let i = 0; i < 16; i++) out[i] = 0;
  out[0] = f / aspect;
  out[5] = f;
  out[10] = -1;
  out[11] = -1;
  out[14] = -near;
  return out;
}

/** Right-handed look-at. `eye`/`center` must already be in the same (camera-relative) frame. */
export function lookAt(out: Mat4, eye: Vec3, center: Vec3, up: Vec3): Mat4 {
  let zx = eye[0]! - center[0]!;
  let zy = eye[1]! - center[1]!;
  let zz = eye[2]! - center[2]!;
  const zlen = Math.hypot(zx, zy, zz);
  if (zlen === 0) return identity(out);
  zx /= zlen;
  zy /= zlen;
  zz /= zlen;

  let xx = up[1]! * zz - up[2]! * zy;
  let xy = up[2]! * zx - up[0]! * zz;
  let xz = up[0]! * zy - up[1]! * zx;
  const xlen = Math.hypot(xx, xy, xz);
  if (xlen === 0) {
    // up is parallel to the view direction; nudge it rather than emitting NaNs.
    xx = 1;
    xy = 0;
    xz = 0;
  } else {
    xx /= xlen;
    xy /= xlen;
    xz /= xlen;
  }

  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;

  out[0] = xx;
  out[1] = yx;
  out[2] = zx;
  out[3] = 0;
  out[4] = xy;
  out[5] = yy;
  out[6] = zy;
  out[7] = 0;
  out[8] = xz;
  out[9] = yz;
  out[10] = zz;
  out[11] = 0;
  out[12] = -(xx * eye[0]! + xy * eye[1]! + xz * eye[2]!);
  out[13] = -(yx * eye[0]! + yy * eye[1]! + yz * eye[2]!);
  out[14] = -(zx * eye[0]! + zy * eye[1]! + zz * eye[2]!);
  out[15] = 1;
  return out;
}

export function toFloat32(out: Float32Array, a: Mat4): Float32Array {
  for (let i = 0; i < 16; i++) out[i] = a[i]!;
  return out;
}
