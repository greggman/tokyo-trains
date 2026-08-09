// X-ray shells, accumulated with weighted-blended order-independent transparency.
//
// A complex is hundreds of nested surfaces with no useful draw order, so sorting
// is out. WBOIT (McGuire/Bavoil) resolves them in a single pass with two targets
// and no sorting at all, which is exactly the trade this view wants: approximate
// ordering, exact independence.
//
// The fresnel term is what makes it read as x-ray rather than fog — grazing
// surfaces light up, face-on surfaces nearly vanish.

struct Camera {
  viewProj : mat4x4<f32>,
  viewport : vec2<f32>,
  tierBlend : f32,
  // Vertical exaggeration. A station complex is ~1.5 km wide and ~60 m deep, a
  // 25:1 aspect, so at true scale the layering the x-ray exists to show collapses
  // into a single plane. Stretching height is standard practice for subsurface
  // views; the UI states the factor so it is never mistaken for real proportion.
  verticalScale : f32,
  eye : vec3<f32>,
  _pad1 : f32,
};

struct Part {
  color : vec4<f32>,
  // x = base alpha, y = fresnel power, z = fresnel amount, w = emphasis 0..1
  params : vec4<f32>,
};

@group(0) @binding(0) var<uniform> camera : Camera;
@group(0) @binding(1) var<storage, read> parts : array<Part>;

struct VertexOut {
  @builtin(position) position : vec4<f32>,
  @location(0) normal : vec3<f32>,
  @location(1) world : vec3<f32>,
  @location(2) @interpolate(flat) part : u32,
};

@vertex
fn vs(
  @location(0) position : vec3<f32>,
  @location(1) normal : vec3<f32>,
  @builtin(instance_index) partIndex : u32,
) -> VertexOut {
  let scaled = vec3<f32>(position.x, position.y * camera.verticalScale, position.z);

  var out : VertexOut;
  out.position = camera.viewProj * vec4<f32>(scaled, 1.0);
  // Normals are left unscaled: the fresnel term wants the true surface
  // orientation, not the stretched one, or every floor would rim-light.
  out.normal = normal;
  out.world = scaled;
  out.part = partIndex;
  return out;
}

struct FragmentOut {
  @location(0) accum : vec4<f32>,
  @location(1) revealage : vec4<f32>,
};

@fragment
fn fs(in : VertexOut) -> FragmentOut {
  let part = parts[in.part];

  let view = normalize(camera.eye - in.world);
  let n = normalize(in.normal);
  let facing = abs(dot(n, view));

  // Grazing surfaces light up; face-on surfaces recede. 80% of the look.
  let fresnel = pow(1.0 - facing, part.params.y);
  var alpha = part.params.x * mix(1.0, fresnel, part.params.z);

  // Emphasis: the selected sub-area keeps full alpha, everything else drops back
  // so a ten-operator complex stays readable. tierBlend fades the whole complex
  // in as the camera closes on it.
  alpha = alpha * part.params.w * camera.tierBlend;
  alpha = clamp(alpha, 0.0, 1.0);

  var rgb = part.color.rgb;
  // Lift the rim so edges read as edges without a separate line pass.
  rgb = rgb + vec3<f32>(fresnel * 0.35);

  // WBOIT weight: nearer fragments win, but never by so much that far ones vanish.
  let z = in.position.z;
  let weight = clamp(
    pow(min(1.0, alpha * 10.0) + 0.01, 3.0) * 1e8 * pow(1.0 - z * 0.9, 3.0),
    1e-2,
    3e3,
  );

  var out : FragmentOut;
  out.accum = vec4<f32>(rgb * alpha, alpha) * weight;
  out.revealage = vec4<f32>(alpha, 0.0, 0.0, 0.0);
  return out;
}
