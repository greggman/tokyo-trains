// GLSL counterpart of lines.wgsl. Keep the two in step; the maths is identical
// and only the plumbing differs.
//
// The one structural difference: WebGL2 has no storage buffers, so instead of
// indexing a point array by segment, each instance carries its own two endpoints
// as vertex attributes. The backend expands the shared point/segment buffers into
// that layout once at load. Style is carried per instance too rather than looked
// up, which also means the highlight pulse arrives as a plain float.

//! VERTEX
uniform mat4 uViewProj;
uniform vec2 uViewport;
uniform float uTierBlend;
uniform float uTime;

// xz of each end, plus each end's track height.
in vec4 aEnds;
in vec2 aHeights;
// rgb + alpha.
in vec4 aColor;
// x = width in pixels, y = 1 while this style is highlighted from the legend,
// z = 1 while this style is shown at all.
in vec3 aStyle;

out vec4 vColor;

void main() {
  vec2 a = aEnds.xy;
  vec2 b = aEnds.zw;

  // Lines follow the track's real height.
  float ya = aHeights.x;
  float yb = aHeights.y;

  vec4 clipA = uViewProj * vec4(a.x, ya, a.y, 1.0);
  vec4 clipB = uViewProj * vec4(b.x, yb, b.y, 1.0);

  // Guard against division by a w that has gone to zero behind the eye.
  float wA = max(clipA.w, 1e-6);
  float wB = max(clipB.w, 1e-6);
  vec2 screenA = (clipA.xy / wA) * uViewport * 0.5;
  vec2 screenB = (clipB.xy / wB) * uViewport * 0.5;

  vec2 dir = screenB - screenA;
  float len = length(dir);
  dir = len < 1e-6 ? vec2(1.0, 0.0) : dir / len;
  vec2 normal = vec2(-dir.y, dir.x);

  // Quad corners: 0,1,2 then 2,1,3 — 0/2 at end A, 1/3 at end B.
  vec2 corners[6] = vec2[6](
    vec2(0.0, -1.0), vec2(1.0, -1.0), vec2(0.0, 1.0),
    vec2(0.0, 1.0), vec2(1.0, -1.0), vec2(1.0, 1.0)
  );
  vec2 c = corners[gl_VertexID];

  float width = max(aStyle.x * mix(1.0, 0.6, uTierBlend), 0.9);
  float pulse = aStyle.y * (0.5 + 0.5 * sin(uTime * 7.0));
  width *= 1.0 + pulse * 2.2;

  vec2 screen = mix(screenA, screenB, c.x) + normal * width * 0.5 * c.y;
  float w = mix(wA, wB, c.x);
  vec2 ndc = screen / (uViewport * 0.5);

  // A filtered-out line collapses to a degenerate quad rather than being culled
  // on the CPU: rebuilding the instance buffer on every checkbox would cost far
  // more than the vertices skipped here.
  //
  // Unless it is being hovered in the legend — flashing a line you have
  // filtered out shows what the checkbox will turn back on.
  // Tested against the highlight flag, not `pulse`: the pulse is a sine and
  // passes through zero twice a cycle, so a hidden line keyed off it would
  // flicker rather than throb.
  if (aStyle.z < 0.5 && aStyle.y < 0.5) {
    gl_Position = vec4(0.0);
    vColor = vec4(0.0);
    return;
  }

  gl_Position = vec4(
    ndc * w,
    mix(clipA.z / wA, clipB.z / wB, c.x) * w,
    w
  );

  float baseAlpha = aColor.a * mix(1.0, 0.9, uTierBlend);
  vec3 rgb = mix(aColor.rgb, vec3(1.0), pulse * 0.55);
  vColor = vec4(rgb, mix(baseAlpha, 1.0, pulse));
}

//! FRAGMENT
precision highp float;

in vec4 vColor;
out vec4 outColor;

void main() {
  outColor = vec4(vColor.rgb * vColor.a, vColor.a);
}
