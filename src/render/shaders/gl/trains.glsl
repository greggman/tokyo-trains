// GLSL counterpart of trains.wgsl — one camera-facing dot per train at the
// network tier.

//! VERTEX
uniform mat4 uViewProj;
uniform vec2 uViewport;
uniform float uTierBlend;
uniform float uVerticalScale;

// xyz = ENU position (y is track height).
in vec3 aPosition;
in vec3 aColor;
in float aDwelling;

out vec3 vColor;
out vec2 vOffset;

void main() {
  vec2 corners[6] = vec2[6](
    vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(-1.0, 1.0),
    vec2(-1.0, 1.0), vec2(1.0, -1.0), vec2(1.0, 1.0)
  );
  vec2 c = corners[gl_VertexID];

  vec4 clip = uViewProj *
    vec4(aPosition.x, aPosition.y * uVerticalScale, aPosition.z, 1.0);
  float w = max(clip.w, 1e-6);

  // A stopped train reads as slightly larger, so platforms visibly pulse as
  // services call. Dots shrink a little once a complex fills the frame, where
  // the structure is the subject.
  float sizePx = mix(4.0, 5.6, aDwelling) * mix(1.0, 0.75, uTierBlend);
  vec2 offset = c * sizePx / (uViewport * 0.5) * w;

  gl_Position = vec4(clip.xy + offset, clip.z, w);
  vColor = aColor;
  vOffset = c;
}

//! FRAGMENT
precision highp float;

in vec3 vColor;
in vec2 vOffset;
out vec4 outColor;

void main() {
  // Round dot with a soft edge, plus a brighter core so trains read against the
  // line they sit on rather than merging into it.
  float r = length(vOffset);
  float alpha = 1.0 - smoothstep(0.55, 1.0, r);
  if (alpha <= 0.0) discard;
  float core = 1.0 - smoothstep(0.0, 0.6, r);
  vec3 rgb = mix(vColor, vec3(1.0), core * 0.55);
  outColor = vec4(rgb * alpha, alpha);
}
