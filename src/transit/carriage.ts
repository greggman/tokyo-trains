/**
 * Where one carriage sits, and which way it points.
 *
 * A carriage is rigid. It lies along the **chord** between its own two ends, not
 * along the tangent at its midpoint, and through a curve that means the body cuts
 * the corner while the coupling gaps open on the outside — which is what a real
 * formation does and what makes a chain of boxes read as a train rather than a
 * smooth ribbon. Orienting to the midpoint tangent instead left every car exactly
 * parallel to the track beneath it, so a curve looked like a bent extrusion.
 *
 * Extracted from the frame loop so the geometry can be checked without a GPU.
 */

export interface Sampler {
  sampleAt(
    railway: number,
    arc: number,
    out: {x: number; y: number; z: number},
  ): void;
}

export interface CarriagePose {
  /** Centre of the body: the midpoint of its own two ends. */
  x: number;
  y: number;
  z: number;
  /** Unit heading in the direction of travel, in the horizontal plane. */
  dx: number;
  dz: number;
  /**
   * Rise over run along that heading — metres of climb per metre travelled
   * horizontally, signed by direction.
   *
   * A gradient rather than a full 3D heading because the renderer exaggerates
   * height and this has to be exaggerated with it. Handing the shader a finished
   * 3D vector computed from true heights would leave the body level while the
   * track it stands on tips four times as steeply.
   */
  slope: number;
}

const back = {x: 0, y: 0, z: 0};
const front = {x: 0, y: 0, z: 0};

/**
 * @param centreArc Arc length at the middle of this carriage.
 * @param halfLengthM Half the body length; the ends are sampled this far either
 *   way along the track.
 * @param direction +1 when the train runs towards increasing arc, -1 otherwise.
 */
export function carriagePose(
  network: Sampler,
  railway: number,
  centreArc: number,
  halfLengthM: number,
  direction: number,
  out: CarriagePose,
): void {
  network.sampleAt(railway, centreArc - halfLengthM, back);
  network.sampleAt(railway, centreArc + halfLengthM, front);

  // Chord along INCREASING arc, deliberately independent of which way this train
  // runs. Sampling "ahead of travel" instead looks equivalent and is not: about
  // 0.08% of route vertices fold back on themselves (shortest-path stitching
  // through stub track), and there a travel-relative sample hands both directions
  // the same vector, which cancels the lateral offset and puts opposing trains
  // back on top of each other. Taking one chord and flipping it cannot.
  let tx = front.x - back.x;
  let tz = front.z - back.z;
  const length = Math.hypot(tx, tz);
  if (length < 1e-4) {
    tx = 1;
    tz = 0;
  } else {
    tx /= length;
    tz /= length;
  }

  out.x = (back.x + front.x) * 0.5;
  out.y = (back.y + front.y) * 0.5;
  out.z = (back.z + front.z) * 0.5;
  out.dx = tx * direction;
  out.dz = tz * direction;
  // Signed with direction like the heading is: a train running the other way
  // down the same slope is descending, and its nose must drop rather than rise.
  out.slope = length < 1e-4 ? 0 : ((front.y - back.y) / length) * direction;
}
