// Instanced polyline segments expanded to a screen-space width.
//
// One instance per segment, six vertices per instance. Expansion happens after
// projection so width is in pixels and lines stay legible at any zoom — which is
// the whole point at the network tier, where a rail line is far thinner than a
// pixel in world units. No geometry shaders anywhere; WebGPU has none.

struct Camera {
  viewProj : mat4x4<f32>,
  viewport : vec2<f32>,
  // 0 at network zoom, 1 inside a complex.
  tierBlend : f32,
  verticalScale : f32,
  eye : vec3<f32>,
  /** Seconds since load; drives the legend-hover pulse. */
  time : f32,
};

struct Style {
  color : vec4<f32>,
  // x = width in pixels, y = depth order, zw unused.
  params : vec4<f32>,
};

@group(0) @binding(0) var<uniform> camera : Camera;
@group(0) @binding(1) var<storage, read> points : array<vec2<f32>>;
@group(0) @binding(2) var<storage, read> segments : array<u32>;
@group(0) @binding(3) var<storage, read> segmentStyle : array<u32>;
@group(0) @binding(4) var<storage, read> styles : array<Style>;
/** 1 while a style is highlighted from the legend, 0 otherwise. */
@group(0) @binding(5) var<storage, read> highlight : array<f32>;

struct VertexOut {
  @builtin(position) position : vec4<f32>,
  @location(0) color : vec4<f32>,
};

@vertex
fn vs(
  @builtin(vertex_index) vertexIndex : u32,
  @builtin(instance_index) instanceIndex : u32,
) -> VertexOut {
  let base = segments[instanceIndex];
  let a = points[base];
  let b = points[base + 1u];

  let styleIndex = segmentStyle[instanceIndex];
  let style = styles[styleIndex];

  // y = 0: the network tier is flat. Station interiors will supply real heights.
  let clipA = camera.viewProj * vec4<f32>(a.x, 0.0, a.y, 1.0);
  let clipB = camera.viewProj * vec4<f32>(b.x, 0.0, b.y, 1.0);

  // Guard against division by a w that has gone to zero behind the eye.
  let wA = max(clipA.w, 1e-6);
  let wB = max(clipB.w, 1e-6);
  let ndcA = clipA.xy / wA;
  let ndcB = clipB.xy / wB;

  let screenA = ndcA * camera.viewport * 0.5;
  let screenB = ndcB * camera.viewport * 0.5;

  var dir = screenB - screenA;
  let len = length(dir);
  if (len < 1e-6) {
    dir = vec2<f32>(1.0, 0.0);
  } else {
    dir = dir / len;
  }
  let normal = vec2<f32>(-dir.y, dir.x);

  // Quad corners: 0,1,2 then 2,1,3 — 0/2 at end A, 1/3 at end B.
  let corner = array<vec2<f32>, 6>(
    vec2<f32>(0.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(0.0, 1.0),
    vec2<f32>(0.0, 1.0), vec2<f32>(1.0, -1.0), vec2<f32>(1.0, 1.0),
  );
  let c = corner[vertexIndex];

  // Network lines thin down as a complex takes over the frame: at platform scale
  // a 2.6 px schematic line would sit on top of the structure it represents.
  var width = max(style.params.x * mix(1.0, 0.4, camera.tierBlend), 0.7);

  // Hovering a company or a line in the legend pulses its track. Widening as
  // well as brightening matters: a single thin line among 147 is easy to miss
  // if only its colour changes.
  let pulse = highlight[styleIndex] * (0.5 + 0.5 * sin(camera.time * 7.0));
  width = width * (1.0 + pulse * 2.2);
  let halfWidth = width * 0.5;
  let screen = mix(screenA, screenB, c.x) + normal * halfWidth * c.y;

  let w = mix(wA, wB, c.x);
  let ndc = screen / (camera.viewport * 0.5);

  var out : VertexOut;
  out.position = vec4<f32>(ndc * w, mix(clipA.z / wA, clipB.z / wB, c.x) * w, w);
  let baseAlpha = style.color.a * mix(1.0, 0.22, camera.tierBlend);
  let rgb = mix(style.color.rgb, vec3<f32>(1.0), pulse * 0.55);
  out.color = vec4<f32>(rgb, mix(baseAlpha, 1.0, pulse));
  return out;
}

@fragment
fn fs(in : VertexOut) -> @location(0) vec4<f32> {
  return vec4<f32>(in.color.rgb * in.color.a, in.color.a);
}
