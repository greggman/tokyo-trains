// Station areas: one instanced, camera-facing ring each, sized by how many lines
// meet there.
//
// Without these the network reads as coloured spaghetti with dots crawling along
// it — you can see the lines but not the thing the lines exist to connect. Sizing
// by interchange count is what makes Shinjuku, Ikebukuro and Shibuya announce
// themselves while a single-line halt stays a speck.

struct Camera {
  viewProj : mat4x4<f32>,
  viewport : vec2<f32>,
  tierBlend : f32,
  verticalScale : f32,
  eye : vec3<f32>,
  time : f32,
};

@group(0) @binding(0) var<uniform> camera : Camera;
// Per area: xy = ENU position, z = line count, w unused.
@group(0) @binding(1) var<storage, read> areas : array<vec4<f32>>;

struct VertexOut {
  @builtin(position) position : vec4<f32>,
  @location(0) offset : vec2<f32>,
  @location(1) @interpolate(flat) lines : f32,
};

@vertex
fn vs(
  @builtin(vertex_index) vertexIndex : u32,
  @builtin(instance_index) instanceIndex : u32,
) -> VertexOut {
  let area = areas[instanceIndex];

  let corner = array<vec2<f32>, 6>(
    vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(-1.0, 1.0),
    vec2<f32>(-1.0, 1.0), vec2<f32>(1.0, -1.0), vec2<f32>(1.0, 1.0),
  );
  let c = corner[vertexIndex];

  let clip = camera.viewProj * vec4<f32>(area.x, 0.0, area.y, 1.0);
  let w = max(clip.w, 1e-6);

  // Screen-space size so a hub stays legible at every zoom, growing with the
  // square root of the interchange count — linear would make Shibuya enormous.
  let sizePx = (2.6 + 2.1 * sqrt(max(area.z - 1.0, 0.0))) *
    mix(1.0, 0.55, camera.tierBlend);
  let offset = c * sizePx / (camera.viewport * 0.5) * w;

  var out : VertexOut;
  out.position = vec4<f32>(clip.xy + offset, clip.z, w);
  out.offset = c;
  out.lines = area.z;
  return out;
}

@fragment
fn fs(in : VertexOut) -> @location(0) vec4<f32> {
  let r = length(in.offset);
  if (r > 1.0) {
    discard;
  }

  // Interchanges read as rings, single-line stops as filled ticks: a ring has an
  // outline the eye picks up as "place", a dot would just look like another train.
  let interchange = clamp((in.lines - 1.0) / 3.0, 0.0, 1.0);
  let inner = mix(0.0, 0.55, interchange);

  let edge = 1.0 - smoothstep(0.72, 1.0, r);
  let hole = smoothstep(inner - 0.18, inner + 0.06, r);
  let alpha = edge * mix(1.0, hole, interchange) * 0.92;
  if (alpha <= 0.002) {
    discard;
  }

  // Warm white so stations sit apart from every line colour rather than
  // competing with one of them.
  let rgb = mix(vec3<f32>(0.72, 0.80, 0.90), vec3<f32>(1.0, 0.96, 0.86), interchange);
  return vec4<f32>(rgb * alpha, alpha);
}
