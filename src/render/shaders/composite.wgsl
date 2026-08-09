// Resolve the weighted-blended OIT targets over whatever is already in the
// swapchain, so the x-ray sits on top of the network map rather than replacing it.

@group(0) @binding(0) var accumTex : texture_2d<f32>;
@group(0) @binding(1) var revealTex : texture_2d<f32>;

struct VertexOut {
  @builtin(position) position : vec4<f32>,
};

@vertex
fn vs(@builtin(vertex_index) vertexIndex : u32) -> VertexOut {
  // Oversized triangle rather than a quad: one primitive, no seam.
  let p = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0),
  );
  var out : VertexOut;
  out.position = vec4<f32>(p[vertexIndex], 0.0, 1.0);
  return out;
}

@fragment
fn fs(in : VertexOut) -> @location(0) vec4<f32> {
  let coord = vec2<i32>(in.position.xy);
  let accum = textureLoad(accumTex, coord, 0);
  let revealage = textureLoad(revealTex, coord, 0).r;

  // Nothing was drawn here; leave the network view untouched.
  if (revealage >= 1.0) {
    discard;
  }

  let colour = accum.rgb / max(accum.a, 1e-5);
  let alpha = 1.0 - revealage;
  return vec4<f32>(colour * alpha, alpha);
}
