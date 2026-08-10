/**
 * The `.stn` container format — shared shape declarations for the writer
 * (tools/lib/stn-write.ts) and the reader (src/assets/stn.ts).
 *
 * Layout:
 *
 *     "STN1"            4 bytes ASCII
 *     version           u32 LE
 *     jsonLength        u32 LE
 *     manifest          jsonLength bytes UTF-8, zero-padded to a 4-byte boundary
 *     chunks            raw binary, back to back, each 4-byte aligned
 *
 * Deliberately not glTF: we need per-sub-area chunking, arc-length track data and
 * stop-point metadata that glTF has no place for, and this is ~100 lines to read.
 * See docs/architecture.md §4.
 */

export const STN_MAGIC = 'STN1';
export const STN_VERSION = 1;

export type ChunkFormat = 'f32' | 'f32x2' | 'f32x3' | 'u32' | 'u16' | 'u8';

export const BYTES_PER_ELEMENT: Record<ChunkFormat, number> = {
  f32: 4,
  f32x2: 8,
  f32x3: 12,
  u32: 4,
  u16: 2,
  u8: 1,
};

export interface ChunkDescriptor {
  name: string;
  fmt: ChunkFormat;
  /** Byte offset from the start of the chunk section. */
  byteOffset: number;
  /** Element count, not bytes. */
  count: number;
}

/** A drawable polyline group sharing one style. */
export interface StyleDescriptor {
  id: string;
  label: string;
  /**
   * The same label in Japanese.
   *
   * Every name the legend shows has to exist in both languages or the panel
   * ends up half-translated, which reads worse than either language alone.
   */
  labelJa: string;
  category: 'coast' | 'river' | 'lake' | 'rail';
  /** Linear RGB, 0..1. */
  color: [number, number, number];
  /**
   * Whether we hold timetables for this line, so trains can actually appear on
   * it. The renderer dims lines without schedules and the legend says why —
   * an empty line must never be mistakable for a line with no service.
   */
  hasSchedule: boolean;
  /** ODPT railway id where one is known, for joining to timetables. */
  railway?: string;
}

export interface BasemapManifest {
  kind: 'basemap';
  origin: [number, number];
  /** ENU metres: [minX, minZ, maxX, maxZ]. */
  bounds: [number, number, number, number];
  /** Geodetic extent actually covered, for honest UI messaging. */
  geoBounds: [number, number, number, number];
  styles: StyleDescriptor[];
  polylineCount: number;
  pointCount: number;
  chunks: ChunkDescriptor[];
  attribution: string[];
}
