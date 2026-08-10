/**
 * How each instanced buffer is laid out for the WebGL2 backend.
 *
 * Split out from renderer-gl.ts so tests can check these against the GLSL
 * without importing a module that pulls in .glsl text files, which Node cannot
 * load. Every stride here has to equal the sum of its attribute sizes, and every
 * attribute name has to exist in the matching shader — both are silent when
 * wrong: a mismatched stride reads neighbouring instances' data and simply draws
 * something plausible but incorrect.
 */
import type {AttributeSpec} from './gl.ts';

/** Floats per instance in each expanded buffer. */
export const LINE_STRIDE = 12; // ends(4) heights(2) color(4) style(2)
export const XRAY_STRIDE = 13; // start(3) end(3) color(4) params(3)
export const TRAIN_STRIDE = 7; // position(3) color(3) dwelling(1)
export const CAR_STRIDE = 11; // center(3) color(3) axis(4) bodyHeight(1)
export const STATION_STRIDE = 3; // xz + line count

export const LINE_ATTRS: AttributeSpec[] = [
  {name: 'aEnds', size: 4, offset: 0},
  {name: 'aHeights', size: 2, offset: 4},
  {name: 'aColor', size: 4, offset: 6},
  {name: 'aStyle', size: 2, offset: 10},
];

export const XRAY_ATTRS: AttributeSpec[] = [
  {name: 'aStart', size: 3, offset: 0},
  {name: 'aEnd', size: 3, offset: 3},
  {name: 'aColor', size: 4, offset: 6},
  {name: 'aParams', size: 3, offset: 10},
];

export const TRAIN_ATTRS: AttributeSpec[] = [
  {name: 'aPosition', size: 3, offset: 0},
  {name: 'aColor', size: 3, offset: 3},
  {name: 'aDwelling', size: 1, offset: 6},
];

export const CAR_ATTRS: AttributeSpec[] = [
  {name: 'aCenter', size: 3, offset: 0},
  {name: 'aColor', size: 3, offset: 3},
  {name: 'aAxis', size: 4, offset: 6},
  {name: 'aBodyHeight', size: 1, offset: 10},
];

export const STATION_ATTRS: AttributeSpec[] = [
  {name: 'aArea', size: 3, offset: 0},
];
