// GLSL counterpart of cars.wgsl — individual carriages as a chain of boxes.
//
// The cube is generated rather than written out as a table: GLSL ES 3.00 cannot
// initialise a 36-element constant array of vec3 without a wall of literals, and
// the per-face normals come out exact either way.

//! VERTEX
uniform mat4 uViewProj;
uniform float uVerticalScale;

// xyz = centre in ENU (y is track height).
in vec3 aCenter;
in vec3 aColor;
// xy = unit heading in the horizontal plane, z = half length, w = half width.
in vec4 aAxis;
// x = body height, y = gradient (rise per metre travelled horizontally).
in vec2 aBody;

out vec3 vNormal;
out vec3 vColor;
out float vAlongCar;

// Face f of a unit cube spanning [-1, 1], as two triangles.
//
// Faces are ordered +x, -x, +y, -y, +z, -z. `axis` is the face's constant
// component, and the two others sweep the quad.
void cubeVertex(int index, out vec3 corner, out vec3 normal) {
  int face = index / 6;
  int vert = index % 6;
  int axis = face / 2;
  float sign = (face % 2 == 0) ? 1.0 : -1.0;

  // Quad corners in the face's own 2D frame, wound so the outward normal is
  // consistent once `sign` flips one of them.
  vec2 quad[6] = vec2[6](
    vec2(-1.0, -1.0), vec2(1.0, -1.0), vec2(1.0, 1.0),
    vec2(-1.0, -1.0), vec2(1.0, 1.0), vec2(-1.0, 1.0)
  );
  vec2 q = quad[vert];
  q.x *= sign;

  normal = vec3(0.0);
  corner = vec3(0.0);
  if (axis == 0) {
    normal.x = sign;
    corner = vec3(sign, q.y, q.x);
  } else if (axis == 1) {
    normal.y = sign;
    corner = vec3(q.x, sign, q.y);
  } else {
    normal.z = sign;
    corner = vec3(q.x, q.y, sign);
  }
}

void main() {
  vec3 corner;
  vec3 normal;
  cubeVertex(gl_VertexID, corner, normal);

  float halfLength = aAxis.z;
  float halfWidth = aAxis.w;
  float bodyHeight = aBody.x;
  float gradient = aBody.y;

  // A full 3D frame, so a carriage on a gradient tips with the track instead of
  // staying level and sinking through it. The gradient is exaggerated with the
  // height, not before it, so the body's pitch and the track's apparent slope
  // cannot disagree.
  vec3 forward = normalize(vec3(aAxis.x, gradient * uVerticalScale, aAxis.y));
  // Cross with world up first: that keeps `right` horizontal, so a carriage on a
  // gradient pitches without also rolling.
  vec3 right = normalize(cross(forward, vec3(0.0, 1.0, 0.0)));
  vec3 up = cross(right, forward);

  vec3 local = vec3(
    corner.x * halfLength,
    corner.y * bodyHeight * 0.5,
    corner.z * halfWidth
  );

  // Exaggerate the rail *height* so the train meets the platform the x-ray
  // draws, but never the body itself. Scaling both turned a 3.6 m carriage into
  // a 14.4 m one.
  vec3 base = vec3(aCenter.x, aCenter.y * uVerticalScale, aCenter.z);
  vec3 world = base
    + forward * local.x
    + right * local.z
    // Lift by half a body so the floor sits on the rail, along the body's own
    // up rather than the world's.
    + up * (local.y + bodyHeight * 0.5);

  gl_Position = uViewProj * vec4(world, 1.0);
  vNormal = forward * normal.x + up * normal.y + right * normal.z;
  vColor = aColor;
  vAlongCar = corner.x;
}

//! FRAGMENT
precision highp float;

in vec3 vNormal;
in vec3 vColor;
in float vAlongCar;
out vec4 outColor;

void main() {
  vec3 n = normalize(vNormal);
  // Fixed key light from above and slightly to one side, enough to separate the
  // roof from the flanks so a chain of boxes reads as solid bodies.
  float key = clamp(dot(n, normalize(vec3(0.35, 0.85, 0.25))), 0.0, 1.0);
  float shade = 0.45 + 0.55 * key;

  vec3 rgb = vColor * shade;
  // A brighter band at the leading end gives the chain an obvious direction.
  rgb += vColor * smoothstep(0.7, 1.0, vAlongCar) * 0.5;

  outColor = vec4(rgb, 1.0);
}
