// GLSL counterpart of stations.wgsl — one ring per station area, sized by how
// many lines meet there.

//! VERTEX
uniform mat4 uViewProj;
uniform vec2 uViewport;
uniform float uTierBlend;

// xy = ENU position, z = line count.
in vec3 aArea;

out vec2 vOffset;
flat out float vLines;

void main() {
  vec2 corners[6] = vec2[6](
    vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(-1.0, 1.0),
    vec2(-1.0, 1.0), vec2(1.0, -1.0), vec2(1.0, 1.0)
  );
  vec2 c = corners[gl_VertexID];

  vec4 clip = uViewProj * vec4(aArea.x, 0.0, aArea.y, 1.0);
  float w = max(clip.w, 1e-6);

  // Screen-space size so a hub stays legible at every zoom, growing with the
  // square root of the interchange count — linear would make Shibuya enormous.
  float sizePx = (2.6 + 2.1 * sqrt(max(aArea.z - 1.0, 0.0))) *
    mix(1.0, 0.55, uTierBlend);
  vec2 offset = c * sizePx / (uViewport * 0.5) * w;

  gl_Position = vec4(clip.xy + offset, clip.z, w);
  vOffset = c;
  vLines = aArea.z;
}

//! FRAGMENT
precision highp float;

in vec2 vOffset;
flat in float vLines;
out vec4 outColor;

void main() {
  float r = length(vOffset);
  if (r > 1.0) discard;

  // Interchanges read as rings, single-line stops as filled ticks: a ring has an
  // outline the eye picks up as "place", a dot would look like another train.
  float interchange = clamp((vLines - 1.0) / 3.0, 0.0, 1.0);
  float inner = mix(0.0, 0.55, interchange);

  float edge = 1.0 - smoothstep(0.72, 1.0, r);
  float hole = smoothstep(inner - 0.18, inner + 0.06, r);
  float alpha = edge * mix(1.0, hole, interchange) * 0.92;
  if (alpha <= 0.002) discard;

  // Warm white so stations sit apart from every line colour rather than
  // competing with one of them.
  vec3 rgb = mix(vec3(0.72, 0.80, 0.90), vec3(1.0, 0.96, 0.86), interchange);
  outColor = vec4(rgb * alpha, alpha);
}
