/**
 * Minimal ESRI shapefile (.shp) reader — PolyLine and Polygon only.
 *
 * The older KSJ datasets (coastline, rivers, lakes) ship shapefiles with no
 * GeoJSON alternative, so this exists to avoid a dependency for what is a very
 * simple container. We read geometry only; the .dbf attribute table is ignored
 * because the basemap needs shapes, not names.
 *
 * Layout: a 100-byte header, then records of [big-endian header][little-endian
 * content]. For both shape types the content is
 * bbox(4 f64) numParts(i32) numPoints(i32) parts(i32[]) points(f64 xy[]).
 * Endianness genuinely is mixed within a record; that is the format, not a bug.
 */

export const SHAPE_NULL = 0;
export const SHAPE_POLYLINE = 3;
export const SHAPE_POLYGON = 5;

export interface ShapeRing {
  /** Interleaved lon/lat pairs. */
  points: Float64Array;
}

export interface ShapeFile {
  shapeType: number;
  /** [minLon, minLat, maxLon, maxLat] */
  bbox: [number, number, number, number];
  /** Every part of every record, flattened — the basemap does not care which record a ring came from. */
  rings: ShapeRing[];
}

export function readShapefile(buffer: Buffer): ShapeFile {
  const view = new DataView(
    buffer.buffer,
    buffer.byteOffset,
    buffer.byteLength,
  );

  const fileCode = view.getInt32(0, false);
  if (fileCode !== 9994) {
    throw new Error(`not a shapefile: file code ${fileCode}`);
  }

  const shapeType = view.getInt32(32, true);
  const bbox: [number, number, number, number] = [
    view.getFloat64(36, true),
    view.getFloat64(44, true),
    view.getFloat64(52, true),
    view.getFloat64(60, true),
  ];

  if (shapeType !== SHAPE_POLYLINE && shapeType !== SHAPE_POLYGON) {
    throw new Error(`unsupported shape type ${shapeType} (want 3 or 5)`);
  }

  const rings: ShapeRing[] = [];
  // The header stores file length in 16-bit words, including the 100-byte header.
  const fileLength = view.getInt32(24, false) * 2;
  let offset = 100;

  while (offset + 8 <= fileLength) {
    // Record header is big-endian; content length is also in 16-bit words.
    const contentLength = view.getInt32(offset + 4, false) * 2;
    let p = offset + 8;

    const recordType = view.getInt32(p, true);
    if (recordType === SHAPE_NULL) {
      offset += 8 + contentLength;
      continue;
    }

    p += 4 + 32; // shape type + per-record bbox
    const numParts = view.getInt32(p, true);
    const numPoints = view.getInt32(p + 4, true);
    p += 8;

    const partStarts: number[] = [];
    for (let i = 0; i < numParts; i++) {
      partStarts.push(view.getInt32(p + i * 4, true));
    }
    p += numParts * 4;

    for (let i = 0; i < numParts; i++) {
      const start = partStarts[i]!;
      const end = i + 1 < numParts ? partStarts[i + 1]! : numPoints;
      const count = end - start;
      if (count < 2) continue;

      const points = new Float64Array(count * 2);
      for (let k = 0; k < count; k++) {
        const src = p + (start + k) * 16;
        points[k * 2] = view.getFloat64(src, true);
        points[k * 2 + 1] = view.getFloat64(src + 8, true);
      }
      rings.push({points});
    }

    offset += 8 + contentLength;
  }

  return {shapeType, bbox, rings};
}
