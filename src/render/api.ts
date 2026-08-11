/**
 * What the application asks of a renderer, and the data it hands over.
 *
 * There are two implementations: WebGPU (renderer.ts) and WebGL2 (renderer-gl.ts).
 * This is deliberately not an RHI — there is no `createPipeline`, no `bindGroup`,
 * no command encoder. Abstracting at that level would mean writing a WebGPU
 * emulator on top of WebGL2 and then using it to reimplement the same five
 * shaders, and the two APIs disagree in exactly the places such a layer would
 * have to paper over: WebGL2 has no storage buffers, so every shader here that
 * indexes one has to be restructured, not merely retargeted.
 *
 * Abstracting at the level of *what is being drawn* costs one interface and two
 * shader sets, and each backend gets to be idiomatic. The shader sets have to be
 * written twice regardless — WGSL and GLSL are different languages.
 */
import type {F32, U32} from '../assets/stn.ts';

export interface ComplexPart {
  subArea: string;
  category: string;
  /** Index of this part's first segment in the shared segment buffer. */
  segmentOffset: number;
  segmentCount: number;
  minY: number;
  maxY: number;
}

export interface ComplexGeometry {
  /** Interleaved ENU x,y,z. */
  points: F32;
  /** Index of the first point of each segment; the second is always +1. */
  segments: U32;
  /** Part index per segment. */
  segmentPart: U32;
  parts: ComplexPart[];
  /** Per part: linear rgb + alpha. */
  partColors: F32;
  /** Per part: width in pixels, brightness, depth-cue strength, unused. */
  partParams: F32;
}

export interface LineGeometry {
  /** Interleaved ENU x,z. */
  points: F32;
  /** Track height per point, parallel to `points`. */
  pointY: F32;
  /** Index of the first point of each segment. */
  segments: U32;
  /** Style index per segment. */
  segmentStyle: U32;
  /** Per style: linear rgb + alpha. */
  styleColors: F32;
  /** Per style: width in pixels. */
  styleWidths: F32;
}

export interface Renderer {
  /** Seconds since load, for time-varying effects like the legend pulse. */
  time: number;
  /** 0 hides the complex entirely, 1 shows it fully. Driven by camera distance. */
  complexOpacity: number;
  /** Camera-to-subject distance in metres; the x-ray depth cue's reference. */
  focusDistance: number;

  setLines(geometry: LineGeometry): void;
  setComplex(geometry: ComplexGeometry): void;
  /**
   * Rewrite per-part colour and style without touching the geometry.
   *
   * Used to hide a complex the camera is nowhere near, by zeroing its alpha.
   */
  updateComplexStyles(colors: F32, params: F32): void;
  /** Per area: x, z, line count, unused. */
  setStationAreas(data: F32): void;
  /** Style indices to pulse, from a legend hover. */
  setHighlightedStyles(styles: Iterable<number>): void;
  /** Show only these style indices; null shows every style. */
  setVisibleStyles(styles: Set<number> | null): void;

  initTrains(capacity: number): void;
  /** Two vec4 per train: xyz + packed rgb, then dwelling flag. */
  updateTrains(data: F32, count: number): void;

  initCars(capacity: number): void;
  /** Three vec4 per carriage; see cars.wgsl for the layout. */
  updateCars(data: F32, count: number): void;

  render(
    viewProj: Float64Array,
    width: number,
    height: number,
    tierBlend: number,
    eye?: Float64Array,
  ): void;
}

/** Which backend a `Renderer` came from, for the status line and for tests. */
export type Backend = 'webgpu' | 'webgl2';
