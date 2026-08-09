import {
  STN_MAGIC,
  BYTES_PER_ELEMENT,
  type ChunkDescriptor,
} from './stn-format.ts';

/**
 * Typed-array views over a plain ArrayBuffer.
 *
 * TypeScript 5.7 made typed arrays generic over their backing buffer, so a bare
 * `Float32Array` now means `Float32Array<ArrayBufferLike>` — which includes
 * `SharedArrayBuffer` and is therefore rejected by WebGPU's `writeBuffer`. These
 * views are always built over a real ArrayBuffer, so say so once here rather than
 * casting at every GPU upload.
 */
export type F32 = Float32Array<ArrayBuffer>;
export type U32 = Uint32Array<ArrayBuffer>;
export type U16 = Uint16Array<ArrayBuffer>;
export type U8 = Uint8Array<ArrayBuffer>;

export interface StnFile<M> {
  manifest: M;
  chunk(name: string): DataView;
  f32(name: string): F32;
  u32(name: string): U32;
  u16(name: string): U16;
  u8(name: string): U8;
}

const align4 = (n: number) => (n + 3) & ~3;

export function parseStn<M>(buffer: ArrayBuffer): StnFile<M> {
  const head = new DataView(buffer);
  const magic = String.fromCharCode(
    head.getUint8(0),
    head.getUint8(1),
    head.getUint8(2),
    head.getUint8(3),
  );
  if (magic !== STN_MAGIC) throw new Error(`not a .stn file (magic "${magic}")`);

  const jsonLength = head.getUint32(8, true);
  const manifest = JSON.parse(
    new TextDecoder().decode(new Uint8Array(buffer, 12, jsonLength)),
  ) as M & {chunks: ChunkDescriptor[]};

  const base = 12 + align4(jsonLength);
  const byName = new Map(manifest.chunks.map(c => [c.name, c]));

  const find = (name: string): ChunkDescriptor => {
    const c = byName.get(name);
    if (!c) throw new Error(`.stn has no chunk "${name}"`);
    return c;
  };

  // Typed-array views need their element alignment; chunks are 4-byte aligned, so
  // f64 would need care but u8/u16/u32/f32 are all safe here.
  const view = <T>(
    name: string,
    ctor: new (b: ArrayBuffer, o: number, l: number) => T,
    perElement: number,
  ): T => {
    const c = find(name);
    return new ctor(buffer, base + c.byteOffset, (c.count * BYTES_PER_ELEMENT[c.fmt]) / perElement);
  };

  return {
    manifest,
    chunk(name) {
      const c = find(name);
      return new DataView(
        buffer,
        base + c.byteOffset,
        c.count * BYTES_PER_ELEMENT[c.fmt],
      );
    },
    f32: name => view(name, Float32Array, 4),
    u32: name => view(name, Uint32Array, 4),
    u16: name => view(name, Uint16Array, 2),
    u8: name => view(name, Uint8Array, 1),
  };
}

export async function loadStn<M>(url: string): Promise<StnFile<M>> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return parseStn<M>(await res.arrayBuffer());
}
