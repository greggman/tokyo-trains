// The station complex, drawn as edges rather than shells.
//
// Translucent surfaces were the obvious way to do an x-ray and the wrong one.
// Shinjuku has 1659 wall ways stacked over eight levels; blending that many
// planes averages them into a fog with no boundaries anywhere, and the passages —
// the thing a station complex actually is — vanish into it completely. Edges have
// boundaries by construction, so a wall reads as a wall and a corridor reads as a
// corridor even with six levels behind it.
//
// It also removes the order-independent-transparency machinery. Additive lines
// commute, so there is no accumulation target, no revealage target, and no
// composite pass — and, because these lines *do* test depth, a carriage drawn
// first now correctly hides the structure behind it. That was the "trains are
// always in front" bug: the old x-ray was composited as a full-screen quad after
// the carriages, so it had no way to be occluded by them.

struct Camera {
  viewProj : mat4x4<f32>,
  viewport : vec2<f32>,
  tierBlend : f32,
  verticalScale : f32,
  eye : vec3<f32>,
  time : f32,
  /** Camera-to-subject distance, in metres; the depth cue's reference length. */
  focusDistance : f32,
};

struct Part {
  color : vec4<f32>,
  // x = width in pixels, y = brightness, z = depth-cue strength, w = unused.
  params : vec4<f32>,
};

@group(0) @binding(0) var<uniform> camera : Camera;
/** Interleaved xyz; indexed manually so no vec3 padding is needed. */
@group(0) @binding(1) var<storage, read> coords : array<f32>;
/** Index of the first point of each segment; the second is always +1. */
@group(0) @binding(2) var<storage, read> segments : array<u32>;
/** Part index per segment. */
@group(0) @binding(3) var<storage, read> segmentPart : array<u32>;
@group(0) @binding(4) var<storage, read> parts : array<Part>;

struct VertexOut {
  @builtin(position) position : vec4<f32>,
  @location(0) color : vec4<f32>,
  /** Signed distance across the line, -1 to 1, for the soft edge. */
  @location(1) across : f32,
};

fn pointAt(i : u32) -> vec3<f32> {
  return vec3<f32>(coords[i * 3u], coords[i * 3u + 1u], coords[i * 3u + 2u]);
}

@vertex
fn vs(
  @builtin(vertex_index) vertexIndex : u32,
  @builtin(instance_index) instanceIndex : u32,
) -> VertexOut {
  let base = segments[instanceIndex];
  var a = pointAt(base);
  var b = pointAt(base + 1u);

  // Exaggerate height exactly as the track and the carriages do, so a platform
  // 38 m down still lines up with the train standing at it.
  a.y = a.y * camera.verticalScale;
  b.y = b.y * camera.verticalScale;

  let part = parts[segmentPart[instanceIndex]];

  let clipA = camera.viewProj * vec4<f32>(a, 1.0);
  let clipB = camera.viewProj * vec4<f32>(b, 1.0);

  let wA = max(clipA.w, 1e-6);
  let wB = max(clipB.w, 1e-6);
  let screenA = (clipA.xy / wA) * camera.viewport * 0.5;
  let screenB = (clipB.xy / wB) * camera.viewport * 0.5;

  var dir = screenB - screenA;
  let len = length(dir);
  if (len < 1e-6) {
    dir = vec2<f32>(1.0, 0.0);
  } else {
    dir = dir / len;
  }
  let normal = vec2<f32>(-dir.y, dir.x);

  let corner = array<vec2<f32>, 6>(
    vec2<f32>(0.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(0.0, 1.0),
    vec2<f32>(0.0, 1.0), vec2<f32>(1.0, -1.0), vec2<f32>(1.0, 1.0),
  );
  let c = corner[vertexIndex];

  // Half a pixel of bleed either side, so the fragment shader has something to
  // taper across and a one-pixel line does not shimmer as the camera moves.
  let halfWidth = part.params.x * 0.5 + 0.5;
  let screen = mix(screenA, screenB, c.x) + normal * halfWidth * c.y;

  let w = mix(wA, wB, c.x);
  let ndc = screen / (camera.viewport * 0.5);

  // Depth cue. Everything is one colour per category, so without this the far
  // side of the complex is exactly as loud as the near side and the whole thing
  // flattens into a single plane of scribble. Measuring against how far the
  // camera is from its subject keeps that true at every zoom: what falls away is
  // always "further than what you are looking at", not a fixed number of metres.
  let mid = mix(a, b, c.x);
  let distance = length(mid - camera.eye);
  let cue = mix(
    1.0,
    clamp(camera.focusDistance * 1.6 / max(distance, 1.0), 0.45, 1.0),
    part.params.z,
  );

  var out : VertexOut;
  out.position = vec4<f32>(ndc * w, mix(clipA.z / wA, clipB.z / wB, c.x) * w, w);
  out.color = vec4<f32>(
    part.color.rgb * part.params.y,
    part.color.a * cue * camera.tierBlend,
  );
  out.across = c.y;
  return out;
}

@fragment
fn fs(in : VertexOut) -> @location(0) vec4<f32> {
  // Taper to nothing at the edge: an unfiltered hard-edged line is the single
  // biggest source of aliasing in a view made almost entirely of thin lines.
  let edge = 1.0 - smoothstep(0.55, 1.0, abs(in.across));
  return vec4<f32>(in.color.rgb * in.color.a * edge, 0.0);
}
