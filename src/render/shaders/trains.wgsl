// Trains at the network tier: one instanced, camera-facing, screen-sized quad
// each. Deliberately the same `pose()` output that will drive full multi-car
// geometry at complex zoom — only the representation changes.

struct Camera {
  viewProj : mat4x4<f32>,
  viewport : vec2<f32>,
  tierBlend : f32,
  verticalScale : f32,
  eye : vec3<f32>,
  time : f32,
};

@group(0) @binding(0) var<uniform> camera : Camera;
// Two vec4 per train:
//   a: xyz = ENU position (y is track height), w = packed rgb
//   b: x = 1 while dwelling
@group(0) @binding(1) var<storage, read> instances : array<vec4<f32>>;

struct VertexOut {
  @builtin(position) position : vec4<f32>,
  @location(0) color : vec3<f32>,
  @location(1) offset : vec2<f32>,
  @location(2) dwelling : f32,
};

fn unpackColor(packed : f32) -> vec3<f32> {
  let bits = bitcast<u32>(packed);
  return vec3<f32>(
    f32((bits >> 16u) & 255u),
    f32((bits >> 8u) & 255u),
    f32(bits & 255u),
  ) / 255.0;
}

@vertex
fn vs(
  @builtin(vertex_index) vertexIndex : u32,
  @builtin(instance_index) instanceIndex : u32,
) -> VertexOut {
  let inst = instances[instanceIndex * 2u];
  let flags = instances[instanceIndex * 2u + 1u];
  let dwelling = flags.x;

  let corner = array<vec2<f32>, 6>(
    vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(-1.0, 1.0),
    vec2<f32>(-1.0, 1.0), vec2<f32>(1.0, -1.0), vec2<f32>(1.0, 1.0),
  );
  let c = corner[vertexIndex];

  let clip = camera.viewProj * vec4<f32>(
    inst.x,
    inst.y * camera.verticalScale,
    inst.z,
    1.0,
  );
  let w = max(clip.w, 1e-6);

  // A stopped train reads as slightly larger, so platforms visibly pulse as
  // services call rather than everything sliding uniformly. Dots shrink a little
  // once a complex fills the frame, where the structure is the subject.
  let sizePx = mix(4.0, 5.6, dwelling) * mix(1.0, 0.75, camera.tierBlend);
  let offset = c * sizePx / (camera.viewport * 0.5) * w;

  var out : VertexOut;
  out.position = vec4<f32>(clip.xy + offset, clip.z, w);
  out.color = unpackColor(inst.w);
  out.offset = c;
  out.dwelling = dwelling;
  return out;
}

@fragment
fn fs(in : VertexOut) -> @location(0) vec4<f32> {
  // Round dot with a soft edge, plus a brighter core so trains read against the
  // line they sit on rather than merging into it.
  let r = length(in.offset);
  let alpha = 1.0 - smoothstep(0.55, 1.0, r);
  if (alpha <= 0.0) {
    discard;
  }
  let core = 1.0 - smoothstep(0.0, 0.6, r);
  let rgb = mix(in.color, vec3<f32>(1.0), core * 0.55);
  return vec4<f32>(rgb * alpha, alpha);
}
