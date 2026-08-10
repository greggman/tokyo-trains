// GLSL counterpart of xray.wgsl — the station complex drawn as edges. See that
// file for why there are no surfaces here.
//
// As with lines.glsl, each instance carries its own two endpoints and its own
// style rather than indexing a storage buffer.

//! VERTEX
uniform mat4 uViewProj;
uniform vec2 uViewport;
uniform float uTierBlend;
uniform float uVerticalScale;
uniform vec3 uEye;
uniform float uFocusDistance;

in vec3 aStart;
in vec3 aEnd;
// rgb + alpha.
in vec4 aColor;
// x = width in pixels, y = brightness, z = depth-cue strength.
in vec3 aParams;

out vec4 vColor;
// Signed distance across the line, -1 to 1, for the soft edge.
out float vAcross;

void main() {
  // Exaggerate height exactly as the track and the carriages do, so a platform
  // 38 m down still lines up with the train standing at it.
  vec3 a = vec3(aStart.x, aStart.y * uVerticalScale, aStart.z);
  vec3 b = vec3(aEnd.x, aEnd.y * uVerticalScale, aEnd.z);

  vec4 clipA = uViewProj * vec4(a, 1.0);
  vec4 clipB = uViewProj * vec4(b, 1.0);

  float wA = max(clipA.w, 1e-6);
  float wB = max(clipB.w, 1e-6);
  vec2 screenA = (clipA.xy / wA) * uViewport * 0.5;
  vec2 screenB = (clipB.xy / wB) * uViewport * 0.5;

  vec2 dir = screenB - screenA;
  float len = length(dir);
  dir = len < 1e-6 ? vec2(1.0, 0.0) : dir / len;
  vec2 normal = vec2(-dir.y, dir.x);

  vec2 corners[6] = vec2[6](
    vec2(0.0, -1.0), vec2(1.0, -1.0), vec2(0.0, 1.0),
    vec2(0.0, 1.0), vec2(1.0, -1.0), vec2(1.0, 1.0)
  );
  vec2 c = corners[gl_VertexID];

  // Half a pixel of bleed either side, so the fragment shader has something to
  // taper across and a one-pixel line does not shimmer as the camera moves.
  float halfWidth = aParams.x * 0.5 + 0.5;
  vec2 screen = mix(screenA, screenB, c.x) + normal * halfWidth * c.y;

  float w = mix(wA, wB, c.x);
  vec2 ndc = screen / (uViewport * 0.5);

  // Depth cue, measured against how far the camera is from its subject rather
  // than a fixed number of metres — see xray.wgsl.
  vec3 mid = mix(a, b, c.x);
  float dist = length(mid - uEye);
  float cue = mix(
    1.0,
    clamp(uFocusDistance * 1.6 / max(dist, 1.0), 0.45, 1.0),
    aParams.z
  );

  gl_Position = vec4(
    ndc * w,
    mix(clipA.z / wA, clipB.z / wB, c.x) * w,
    w
  );
  vColor = vec4(aColor.rgb * aParams.y, aColor.a * cue * uTierBlend);
  vAcross = c.y;
}

//! FRAGMENT
precision highp float;

in vec4 vColor;
in float vAcross;
out vec4 outColor;

void main() {
  float edge = 1.0 - smoothstep(0.55, 1.0, abs(vAcross));
  outColor = vec4(vColor.rgb * vColor.a * edge, 0.0);
}
