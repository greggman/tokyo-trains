// Individual carriages, for trains close enough that a dot is no longer honest.
//
// A train is a chain of boxes laid along the track and spaced by coupling gap, so
// it bends through curves and visibly draws into a platform rather than sliding
// as a single mark. Distant trains stay dots — see cars.ts for the changeover.

struct Camera {
  viewProj : mat4x4<f32>,
  viewport : vec2<f32>,
  tierBlend : f32,
  verticalScale : f32,
  eye : vec3<f32>,
  time : f32,
};

@group(0) @binding(0) var<uniform> camera : Camera;
// Three vec4 per carriage:
//   a: xyz = centre in ENU (y is track height), w = packed rgb
//   b: xy = unit heading in the horizontal plane, z = half length, w = half width
//   c: x = body height, y = gradient (rise per metre travelled horizontally)
@group(0) @binding(1) var<storage, read> cars : array<vec4<f32>>;

struct VertexOut {
  @builtin(position) position : vec4<f32>,
  @location(0) normal : vec3<f32>,
  @location(1) colour : vec3<f32>,
  @location(2) alongCar : f32,
};

fn unpackColour(packed : f32) -> vec3<f32> {
  let bits = bitcast<u32>(packed);
  return vec3<f32>(
    f32((bits >> 16u) & 255u),
    f32((bits >> 8u) & 255u),
    f32(bits & 255u),
  ) / 255.0;
}

// Unit cube spanning [-1, 1], as six quads. Written out rather than derived so
// the per-face normals stay exact and flat — a train body should read as facets,
// not as something smooth-shaded.
fn cubeCorner(i : u32) -> vec3<f32> {
  var verts = array<vec3<f32>, 36>(
    // +x
    vec3<f32>(1.0, -1.0, -1.0), vec3<f32>(1.0, 1.0, -1.0), vec3<f32>(1.0, 1.0, 1.0),
    vec3<f32>(1.0, -1.0, -1.0), vec3<f32>(1.0, 1.0, 1.0), vec3<f32>(1.0, -1.0, 1.0),
    // -x
    vec3<f32>(-1.0, -1.0, 1.0), vec3<f32>(-1.0, 1.0, 1.0), vec3<f32>(-1.0, 1.0, -1.0),
    vec3<f32>(-1.0, -1.0, 1.0), vec3<f32>(-1.0, 1.0, -1.0), vec3<f32>(-1.0, -1.0, -1.0),
    // +y
    vec3<f32>(-1.0, 1.0, -1.0), vec3<f32>(-1.0, 1.0, 1.0), vec3<f32>(1.0, 1.0, 1.0),
    vec3<f32>(-1.0, 1.0, -1.0), vec3<f32>(1.0, 1.0, 1.0), vec3<f32>(1.0, 1.0, -1.0),
    // -y
    vec3<f32>(-1.0, -1.0, 1.0), vec3<f32>(-1.0, -1.0, -1.0), vec3<f32>(1.0, -1.0, -1.0),
    vec3<f32>(-1.0, -1.0, 1.0), vec3<f32>(1.0, -1.0, -1.0), vec3<f32>(1.0, -1.0, 1.0),
    // +z
    vec3<f32>(-1.0, -1.0, 1.0), vec3<f32>(1.0, -1.0, 1.0), vec3<f32>(1.0, 1.0, 1.0),
    vec3<f32>(-1.0, -1.0, 1.0), vec3<f32>(1.0, 1.0, 1.0), vec3<f32>(-1.0, 1.0, 1.0),
    // -z
    vec3<f32>(1.0, -1.0, -1.0), vec3<f32>(-1.0, -1.0, -1.0), vec3<f32>(-1.0, 1.0, -1.0),
    vec3<f32>(1.0, -1.0, -1.0), vec3<f32>(-1.0, 1.0, -1.0), vec3<f32>(1.0, 1.0, -1.0),
  );
  return verts[i];
}

fn cubeNormal(i : u32) -> vec3<f32> {
  let face = i / 6u;
  var normals = array<vec3<f32>, 6>(
    vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(-1.0, 0.0, 0.0),
    vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(0.0, -1.0, 0.0),
    vec3<f32>(0.0, 0.0, 1.0), vec3<f32>(0.0, 0.0, -1.0),
  );
  return normals[face];
}

@vertex
fn vs(
  @builtin(vertex_index) vertexIndex : u32,
  @builtin(instance_index) instanceIndex : u32,
) -> VertexOut {
  let a = cars[instanceIndex * 3u];
  let b = cars[instanceIndex * 3u + 1u];
  let c = cars[instanceIndex * 3u + 2u];

  let halfLength = b.z;
  let halfWidth = b.w;
  let bodyHeight = c.x;
  let gradient = c.y;

  let corner = cubeCorner(vertexIndex);
  let normal = cubeNormal(vertexIndex);

  // A full 3D frame, so a carriage on a gradient tips with the track instead of
  // staying level and sinking through it. Around Shinjuku the Oedo Line drops
  // 38.5 m over its approach; with a fixed up-vector the bodies stayed flat and
  // the chain read as a staircase of level boxes rather than a descending train.
  //
  // The gradient is exaggerated with the height, not before it. The vertical
  // scale is applied here rather than on the CPU precisely so the body's pitch
  // and the track's apparent slope cannot disagree.
  let forward = normalize(vec3<f32>(
    b.x,
    gradient * camera.verticalScale,
    b.y,
  ));
  // Cross with world up first: that keeps `right` horizontal, so a carriage on a
  // gradient pitches without also rolling.
  let right = normalize(cross(forward, vec3<f32>(0.0, 1.0, 0.0)));
  let up = cross(right, forward);

  let local = vec3<f32>(
    corner.x * halfLength,
    corner.y * bodyHeight * 0.5,
    corner.z * halfWidth,
  );

  // Exaggerate the rail *height* so the train meets the platform the x-ray
  // draws, but never the body itself. Scaling both turned a 3.6 m carriage into
  // a 14.4 m one — a tall thin plate standing across the track rather than a box
  // lying along it.
  let base = vec3<f32>(a.x, a.y * camera.verticalScale, a.z);
  let world = base
    + forward * local.x
    + right * local.z
    // Lift by half a body so the floor sits on the rail, along the body's own
    // up rather than the world's.
    + up * (local.y + bodyHeight * 0.5);

  let worldNormal =
    forward * normal.x + up * normal.y + right * normal.z;

  var out : VertexOut;
  out.position = camera.viewProj * vec4<f32>(world, 1.0);
  out.normal = worldNormal;
  out.colour = unpackColour(a.w);
  out.alongCar = corner.x;
  return out;
}

@fragment
fn fs(in : VertexOut) -> @location(0) vec4<f32> {
  let n = normalize(in.normal);
  // Fixed key light from above and slightly to one side. Enough to separate the
  // roof from the flanks so a chain of boxes reads as solid bodies.
  let key = clamp(dot(n, normalize(vec3<f32>(0.35, 0.85, 0.25))), 0.0, 1.0);
  let shade = 0.45 + 0.55 * key;

  var rgb = in.colour * shade;
  // A brighter band at the leading end gives the chain an obvious direction.
  rgb = rgb + in.colour * smoothstep(0.7, 1.0, in.alongCar) * 0.5;

  return vec4<f32>(rgb, 1.0);
}
