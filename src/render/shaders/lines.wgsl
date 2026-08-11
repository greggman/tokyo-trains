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
  time : f32,
  eye : vec3<f32>,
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
/**
 * Two floats per style: [0] is 1 while it is highlighted from the legend, [1] is
 * 1 while it is shown at all.
 */
@group(0) @binding(5) var<storage, read> styleFlags : array<f32>;
/** Track height per point; zero for water and for surface lines. */
@group(0) @binding(6) var<storage, read> pointY : array<f32>;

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

  // Lines follow the track's real height. A subway line that stayed at ground
  // level while its trains ran 38 m below would read as two unrelated things.
  let ya = pointY[base];
  let yb = pointY[base + 1u];

  let clipA = camera.viewProj * vec4<f32>(a.x, ya, a.y, 1.0);
  let clipB = camera.viewProj * vec4<f32>(b.x, yb, b.y, 1.0);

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

  // Lines stay visible inside a complex — they are what says which line a train
  // belongs to, and they now run at the same height as the track. Only a modest
  // thinning, so a schematic stroke does not sit fatter than the carriages on it.
  var width = max(style.params.x * mix(1.0, 0.6, camera.tierBlend), 0.9);

  // Hovering a company or a line in the legend pulses its track. Widening as
  // well as brightening matters: a single thin line among 147 is easy to miss
  // if only its colour changes.
  let pulse = styleFlags[styleIndex * 2u] * (0.5 + 0.5 * sin(camera.time * 7.0));
  width = width * (1.0 + pulse * 2.2);
  let halfWidth = width * 0.5;
  let screen = mix(screenA, screenB, c.x) + normal * halfWidth * c.y;

  let w = mix(wA, wB, c.x);
  let ndc = screen / (camera.viewport * 0.5);

  var out : VertexOut;
  // A filtered-out line collapses to a degenerate quad rather than being culled
  // on the CPU: the segment buffer is static and shared, and rebuilding it on
  // every checkbox would cost far more than the vertices skipped here.
  //
  // Unless it is being hovered in the legend. Flashing a line you have filtered
  // *out* is the whole point of hovering it — it shows what the checkbox will
  // turn back on, which you cannot otherwise find out without ticking it.
  // Tested against the highlight flag, not `pulse`: the pulse is a sine and
  // passes through zero twice a cycle, so a hidden line keyed off it would
  // flicker in and out rather than throb.
  let shown = styleFlags[styleIndex * 2u + 1u];
  let highlighted = styleFlags[styleIndex * 2u];
  if (shown < 0.5 && highlighted < 0.5) {
    out.position = vec4<f32>(0.0, 0.0, 0.0, 0.0);
    out.color = vec4<f32>(0.0);
    return out;
  }
  out.position = vec4<f32>(ndc * w, mix(clipA.z / wA, clipB.z / wB, c.x) * w, w);
  let baseAlpha = style.color.a * mix(1.0, 0.9, camera.tierBlend);
  let rgb = mix(style.color.rgb, vec3<f32>(1.0), pulse * 0.55);
  out.color = vec4<f32>(rgb, mix(baseAlpha, 1.0, pulse));
  return out;
}

@fragment
fn fs(in : VertexOut) -> @location(0) vec4<f32> {
  return vec4<f32>(in.color.rgb * in.color.a, in.color.a);
}
