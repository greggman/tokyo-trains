import {writeFile} from 'node:fs/promises';
import {
  STN_MAGIC,
  STN_VERSION,
  BYTES_PER_ELEMENT,
  type ChunkDescriptor,
  type ChunkFormat,
} from '../../src/assets/stn-format.ts';

export interface PendingChunk {
  name: string;
  fmt: ChunkFormat;
  data: Float32Array | Uint32Array | Uint16Array | Uint8Array;
}

const align4 = (n: number) => (n + 3) & ~3;

/**
 * Write a `.stn` container. `manifest` is written verbatim except that a `chunks`
 * array is injected describing where each chunk landed.
 */
export async function writeStn(
  path: string,
  manifest: Record<string, unknown>,
  chunks: PendingChunk[],
): Promise<number> {
  const descriptors: ChunkDescriptor[] = [];
  let byteOffset = 0;
  for (const chunk of chunks) {
    const bytes = chunk.data.byteLength;
    const perElement = BYTES_PER_ELEMENT[chunk.fmt];
    descriptors.push({
      name: chunk.name,
      fmt: chunk.fmt,
      byteOffset,
      count: bytes / perElement,
    });
    byteOffset = align4(byteOffset + bytes);
  }

  const json = Buffer.from(
    JSON.stringify({...manifest, chunks: descriptors}),
    'utf8',
  );
  const jsonPadded = align4(json.byteLength);

  const header = Buffer.alloc(12);
  header.write(STN_MAGIC, 0, 'ascii');
  header.writeUInt32LE(STN_VERSION, 4);
  header.writeUInt32LE(json.byteLength, 8);

  const out = Buffer.alloc(12 + jsonPadded + byteOffset);
  header.copy(out, 0);
  json.copy(out, 12);

  const base = 12 + jsonPadded;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    const at = base + descriptors[i]!.byteOffset;
    Buffer.from(
      chunk.data.buffer,
      chunk.data.byteOffset,
      chunk.data.byteLength,
    ).copy(out, at);
  }

  await writeFile(path, out);
  return out.byteLength;
}
