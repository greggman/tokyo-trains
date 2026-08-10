/**
 * Guards on the WebGL2 backend's two silent failure modes.
 *
 * Neither of these throws when it is wrong. A stride that disagrees with its
 * attribute list reads adjacent instances' floats and draws something plausible
 * but incorrect; a shader constant tuned in WGSL and not in GLSL gives two
 * backends that quietly disagree about what the same scene looks like. Both are
 * exactly the kind of thing that survives a screenshot.
 */
import {test, suite} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {splitShaderSource} from '../src/render/gl.ts';
import {
  LINE_ATTRS,
  LINE_STRIDE,
  XRAY_ATTRS,
  XRAY_STRIDE,
  TRAIN_ATTRS,
  TRAIN_STRIDE,
  CAR_ATTRS,
  CAR_STRIDE,
  STATION_ATTRS,
  STATION_STRIDE,
} from '../src/render/gl-layout.ts';
import type {AttributeSpec} from '../src/render/gl.ts';

const SHADERS = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'src',
  'render',
  'shaders',
);

const PROGRAMS: Array<{
  name: string;
  stride: number;
  attrs: AttributeSpec[];
  /** Constants the GLSL legitimately does not have, and why. */
  glslOmits?: Record<string, string>;
}> = [
  {name: 'lines', stride: LINE_STRIDE, attrs: LINE_ATTRS},
  {name: 'xray', stride: XRAY_STRIDE, attrs: XRAY_ATTRS},
  {
    name: 'trains',
    stride: TRAIN_STRIDE,
    attrs: TRAIN_ATTRS,
    // WebGPU unpacks the 0xRRGGBB float in the shader because it reads the pose
    // buffer directly; the GL backend has already expanded it to three floats on
    // the CPU by the time the shader sees it.
    glslOmits: {'255': 'colour is unpacked on the CPU'},
  },
  {
    name: 'cars',
    stride: CAR_STRIDE,
    attrs: CAR_ATTRS,
    glslOmits: {'255': 'colour is unpacked on the CPU'},
  },
  {name: 'stations', stride: STATION_STRIDE, attrs: STATION_ATTRS},
];

const glsl = (name: string) =>
  readFile(join(SHADERS, 'gl', `${name}.glsl`), 'utf8');
const wgsl = (name: string) => readFile(join(SHADERS, `${name}.wgsl`), 'utf8');

/**
 * Numeric literals that shape the picture, as opposed to structural ones.
 *
 * 0, 1, 0.5 and friends are indexing and midpoints — they appear in both
 * languages for unrelated reasons and would drown the signal. What is left is
 * the tuning: widths, thresholds, falloffs, blend amounts.
 */
function lookConstants(source: string): Set<string> {
  const stripped = source.replace(/\/\/.*$/gm, '');
  const out = new Set<string>();
  for (const match of stripped.matchAll(/(?<![\w.])(\d+\.\d+)/g)) {
    const value = Number(match[1]);
    if ([0, 1, 0.5, 2, 3, 6, 36].includes(value)) continue;
    out.add(value.toString());
  }
  return out;
}

suite('the WebGL2 backend agrees with the WebGPU one', () => {
  test('every stride equals the sum of its attribute sizes', () => {
    for (const {name, stride, attrs} of PROGRAMS) {
      const sum = attrs.reduce((n, a) => n + a.size, 0);
      assert.equal(
        sum,
        stride,
        `${name}: attributes total ${sum}, not ${stride}`,
      );

      // And they have to tile the stride with no gaps or overlaps, since the
      // expansion loops write by offset.
      let next = 0;
      for (const attr of [...attrs].sort((a, b) => a.offset - b.offset)) {
        assert.equal(
          attr.offset,
          next,
          `${name}.${attr.name} starts at ${attr.offset}, not ${next}`,
        );
        next += attr.size;
      }
    }
  });

  test('every declared attribute exists in its shader', async () => {
    for (const {name, attrs} of PROGRAMS) {
      const source = await glsl(name);
      for (const attr of attrs) {
        const declared = new RegExp(`\\bin\\s+\\w+\\s+${attr.name}\\b`).test(
          source,
        );
        assert.ok(declared, `${name}.glsl never declares in ${attr.name}`);
      }
    }
  });

  test('each shader splits into two stages that both compile-ready', async () => {
    for (const {name} of PROGRAMS) {
      const [vertex, fragment] = splitShaderSource(await glsl(name), name);
      for (const [stage, source] of [
        ['vertex', vertex],
        ['fragment', fragment],
      ] as const) {
        assert.ok(
          source.startsWith('#version 300 es\n'),
          `${name} ${stage}: GLSL ES 3.00 requires #version on the first line`,
        );
        assert.ok(
          source.includes('void main()'),
          `${name} ${stage}: no entry point`,
        );
      }
      // gl_VertexID picks the corner in every one of these; a fragment stage
      // that mentions it means the marker landed in the wrong place.
      assert.ok(
        vertex.includes('gl_VertexID'),
        `${name}: vertex stage is empty`,
      );
      assert.ok(
        !fragment.includes('gl_VertexID'),
        `${name}: the split put vertex code in the fragment stage`,
      );
    }
  });

  test('a missing marker is an error, not a silently empty shader', () => {
    assert.throws(
      () => splitShaderSource('void main() {}', 'nameless'),
      /missing.*VERTEX/,
    );
    assert.throws(
      () => splitShaderSource('//! FRAGMENT\n//! VERTEX\n', 'backwards'),
      /missing.*VERTEX/,
    );
  });

  test('the two shader languages share their tuning constants', async () => {
    for (const {name, glslOmits} of PROGRAMS) {
      const inWgsl = lookConstants(await wgsl(name));
      const inGlsl = lookConstants(await glsl(name));
      const missing = [...inWgsl].filter(
        v => !inGlsl.has(v) && glslOmits?.[v] === undefined,
      );
      assert.deepEqual(
        missing,
        [],
        `${name}.wgsl tunes ${missing.join(', ')} but ${name}.glsl does not — ` +
          'the two backends would draw different pictures',
      );
    }
  });
});
