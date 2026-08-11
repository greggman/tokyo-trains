/**
 * The WebGL2 fallback, used when WebGPU is unavailable or refuses a device.
 *
 * It draws the same scene as renderer.ts in the same order, with the same depth
 * rules. Two differences are structural rather than cosmetic:
 *
 *  - **No storage buffers.** Every WGSL shader here indexes one; WebGL2 has none.
 *    So each instance carries its own data as vertex attributes instead, and the
 *    per-segment geometry that WebGPU indexes indirectly is expanded once at load
 *    (`expandLines`, `expandXray`). That costs a few megabytes and buys a data
 *    path that is core in both APIs.
 *  - **No per-frame uniform buffer.** Five plain uniforms per program is less
 *    machinery than a UBO for the same six values.
 *
 * Everything else — pass order, blend modes, depth state — is deliberately a
 * one-to-one match, because the two backends are supposed to produce the same
 * picture and any divergence should be a bug rather than a design.
 */
import type {F32} from '../assets/stn.ts';
import type {ComplexGeometry, LineGeometry, Renderer} from './api.ts';
import {
  compile,
  instancedVao,
  splitShaderSource as split,
  Uniforms,
  type AttributeSpec,
} from './gl.ts';
import linesGlsl from './shaders/gl/lines.glsl';
import xrayGlsl from './shaders/gl/xray.glsl';
import carsGlsl from './shaders/gl/cars.glsl';
import trainsGlsl from './shaders/gl/trains.glsl';
import stationsGlsl from './shaders/gl/stations.glsl';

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
} from './gl-layout.ts';

/** Unpack the 0xRRGGBB float the pose buffers carry. */
function unpackColor(packed: number, out: Float32Array, at: number): void {
  const bits = new Uint32Array(new Float32Array([packed]).buffer)[0]!;
  out[at] = ((bits >> 16) & 255) / 255;
  out[at + 1] = ((bits >> 8) & 255) / 255;
  out[at + 2] = (bits & 255) / 255;
}

interface Program {
  program: WebGLProgram;
  uniforms: Uniforms;
  vao: WebGLVertexArrayObject;
  buffer: WebGLBuffer;
}

export class GlRenderer implements Renderer {
  time = 0;
  complexOpacity = 0;
  focusDistance = 1000;

  /** Background, linear RGB. Matches the WebGPU backend's clear colour. */
  background: [number, number, number] = [0.008, 0.012, 0.02];

  private lines?: Program;
  private lineCount = 0;
  /** Per-instance style data, kept so a legend hover can rewrite the pulse flag. */
  private lineData?: Float32Array;
  private lineStyleOfInstance?: Uint32Array;
  private highlighted = new Set<number>();
  /** Styles to draw, or null for all of them. */
  private visible: Set<number> | null = null;

  private xray?: Program;
  private xrayCount = 0;
  /** Kept so per-part style changes can be pushed back into the instances. */
  private xrayData?: Float32Array;
  private xrayPartOfInstance?: Uint32Array;

  private stations?: Program;
  private stationCount = 0;

  private trains?: Program;
  private trainCount = 0;
  private trainData?: Float32Array;

  private cars?: Program;
  private carCount = 0;
  private carData?: Float32Array;

  private constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly canvas: HTMLCanvasElement,
  ) {}

  static create(canvas: HTMLCanvasElement): GlRenderer {
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: true,
      depth: true,
      // The scene is drawn back-to-front in one pass and never reads back, so
      // there is nothing to preserve between frames.
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    });
    if (!gl) throw new Error('WebGL2 is not available');
    return new GlRenderer(gl, canvas);
  }

  private build(
    source: string,
    label: string,
    strideFloats: number,
    attributes: AttributeSpec[],
  ): Program {
    const [vertexSource, fragmentSource] = split(source, label);
    const program = compile(this.gl, vertexSource, fragmentSource, label);
    const buffer = this.gl.createBuffer();
    return {
      program,
      uniforms: new Uniforms(this.gl, program),
      vao: instancedVao(this.gl, program, buffer, strideFloats, attributes),
      buffer,
    };
  }

  /**
   * Reserve the whole capacity once, then rewrite only the live prefix each
   * frame. Calling bufferData every frame would reallocate 6000 carriages'
   * worth of storage sixty times a second for no reason.
   */
  private reserve(target: Program, data: Float32Array): void {
    const {gl} = this;
    gl.bindBuffer(gl.ARRAY_BUFFER, target.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, data.byteLength, gl.DYNAMIC_DRAW);
  }

  private upload(
    target: Program,
    data: Float32Array,
    count: number,
    strideFloats: number,
  ): void {
    const {gl} = this;
    gl.bindBuffer(gl.ARRAY_BUFFER, target.buffer);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, data, 0, count * strideFloats);
  }

  // --- Geometry ------------------------------------------------------------

  setLines(geometry: LineGeometry): void {
    const {gl} = this;
    this.lines = this.build(linesGlsl, 'lines', LINE_STRIDE, LINE_ATTRS);
    this.lineCount = geometry.segments.length;

    const data = new Float32Array(this.lineCount * LINE_STRIDE);
    const styleOf = new Uint32Array(this.lineCount);
    for (let i = 0; i < this.lineCount; i++) {
      const base = geometry.segments[i]!;
      const style = geometry.segmentStyle[i]!;
      const at = i * LINE_STRIDE;
      data[at] = geometry.points[base * 2]!;
      data[at + 1] = geometry.points[base * 2 + 1]!;
      data[at + 2] = geometry.points[(base + 1) * 2]!;
      data[at + 3] = geometry.points[(base + 1) * 2 + 1]!;
      data[at + 4] = geometry.pointY[base]!;
      data[at + 5] = geometry.pointY[base + 1]!;
      data[at + 6] = geometry.styleColors[style * 4]!;
      data[at + 7] = geometry.styleColors[style * 4 + 1]!;
      data[at + 8] = geometry.styleColors[style * 4 + 2]!;
      data[at + 9] = geometry.styleColors[style * 4 + 3]!;
      data[at + 10] = geometry.styleWidths[style]!;
      data[at + 11] = 0; // legend-hover pulse
      data[at + 12] = 1; // shown until a filter says otherwise
      styleOf[i] = style;
    }

    this.lineData = data;
    this.lineStyleOfInstance = styleOf;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.lines.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
  }

  setComplex(geometry: ComplexGeometry): void {
    const {gl} = this;
    this.xray = this.build(xrayGlsl, 'xray', XRAY_STRIDE, XRAY_ATTRS);
    this.xrayCount = geometry.segments.length;

    const data = new Float32Array(this.xrayCount * XRAY_STRIDE);
    this.xrayPartOfInstance = new Uint32Array(geometry.segmentPart);
    for (let i = 0; i < this.xrayCount; i++) {
      const base = geometry.segments[i]!;
      const part = geometry.segmentPart[i]!;
      const at = i * XRAY_STRIDE;
      for (let k = 0; k < 3; k++) {
        data[at + k] = geometry.points[base * 3 + k]!;
        data[at + 3 + k] = geometry.points[(base + 1) * 3 + k]!;
      }
      for (let k = 0; k < 4; k++) {
        data[at + 6 + k] = geometry.partColors[part * 4 + k]!;
      }
      for (let k = 0; k < 3; k++) {
        data[at + 10 + k] = geometry.partParams[part * 4 + k]!;
      }
    }

    this.xrayData = data;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.xray.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
  }

  /**
   * Rewrite per-part colour and style.
   *
   * WebGPU keeps parts in a small storage buffer it can rewrite on its own;
   * without storage buffers the style lives per instance, so this walks every
   * segment. It runs only when the set of visible complexes changes.
   */
  updateComplexStyles(colors: F32, params: F32): void {
    const data = this.xrayData;
    const partOf = this.xrayPartOfInstance;
    if (!data || !partOf || !this.xray) return;
    for (let i = 0; i < this.xrayCount; i++) {
      const part = partOf[i]!;
      const at = i * XRAY_STRIDE;
      for (let k = 0; k < 4; k++) data[at + 6 + k] = colors[part * 4 + k]!;
      for (let k = 0; k < 3; k++) data[at + 10 + k] = params[part * 4 + k]!;
    }
    const {gl} = this;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.xray.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
  }

  setStationAreas(data: F32): void {
    const {gl} = this;
    this.stations = this.build(
      stationsGlsl,
      'stations',
      STATION_STRIDE,
      STATION_ATTRS,
    );
    this.stationCount = data.length / 4;

    // The source carries a fourth unused float per area; drop it rather than
    // paying for it on every vertex fetch.
    const packed = new Float32Array(this.stationCount * STATION_STRIDE);
    for (let i = 0; i < this.stationCount; i++) {
      packed[i * 3] = data[i * 4]!;
      packed[i * 3 + 1] = data[i * 4 + 1]!;
      packed[i * 3 + 2] = data[i * 4 + 2]!;
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.stations.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, packed, gl.STATIC_DRAW);
  }

  setHighlightedStyles(styles: Iterable<number>): void {
    const next = new Set(styles);
    // Nothing to do if the hover has not actually changed — this is driven by
    // pointer movement over the legend and fires far more often than it changes.
    if (
      next.size === this.highlighted.size &&
      [...next].every(s => this.highlighted.has(s))
    ) {
      return;
    }
    this.highlighted = next;
    this.rewriteStyleFlags();
  }

  setVisibleStyles(styles: Set<number> | null): void {
    this.visible = styles;
    this.rewriteStyleFlags();
  }

  /**
   * Push the pulse and shown flags back into the instance buffer.
   *
   * WebGPU keeps these in a tiny per-style storage buffer it can rewrite on its
   * own; without storage buffers the flags live per instance, so changing one
   * style means walking every segment. At ~200k segments that is a few
   * milliseconds, and it only happens on a legend hover or a checkbox.
   */
  private rewriteStyleFlags(): void {
    const data = this.lineData;
    const styleOf = this.lineStyleOfInstance;
    if (!data || !styleOf || !this.lines) return;
    for (let i = 0; i < this.lineCount; i++) {
      const style = styleOf[i]!;
      data[i * LINE_STRIDE + 11] = this.highlighted.has(style) ? 1 : 0;
      data[i * LINE_STRIDE + 12] =
        this.visible === null || this.visible.has(style) ? 1 : 0;
    }
    const {gl} = this;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.lines.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
  }

  // --- Per-frame instances -------------------------------------------------

  initTrains(capacity: number): void {
    this.trains = this.build(trainsGlsl, 'trains', TRAIN_STRIDE, TRAIN_ATTRS);
    this.trainData = new Float32Array(Math.max(capacity, 1) * TRAIN_STRIDE);
    this.reserve(this.trains, this.trainData);
  }

  updateTrains(data: F32, count: number): void {
    const out = this.trainData;
    if (!out || !this.trains) return;
    this.trainCount = Math.min(count, out.length / TRAIN_STRIDE);
    for (let i = 0; i < this.trainCount; i++) {
      const at = i * TRAIN_STRIDE;
      out[at] = data[i * 8]!;
      out[at + 1] = data[i * 8 + 1]!;
      out[at + 2] = data[i * 8 + 2]!;
      unpackColor(data[i * 8 + 3]!, out, at + 3);
      out[at + 6] = data[i * 8 + 4]!;
    }
    this.upload(this.trains, out, this.trainCount, TRAIN_STRIDE);
  }

  initCars(capacity: number): void {
    this.cars = this.build(carsGlsl, 'cars', CAR_STRIDE, CAR_ATTRS);
    this.carData = new Float32Array(Math.max(capacity, 1) * CAR_STRIDE);
    this.reserve(this.cars, this.carData);
  }

  updateCars(data: F32, count: number): void {
    const out = this.carData;
    if (!out || !this.cars) return;
    this.carCount = Math.min(count, out.length / CAR_STRIDE);
    for (let i = 0; i < this.carCount; i++) {
      const at = i * CAR_STRIDE;
      out[at] = data[i * 12]!;
      out[at + 1] = data[i * 12 + 1]!;
      out[at + 2] = data[i * 12 + 2]!;
      unpackColor(data[i * 12 + 3]!, out, at + 3);
      out[at + 6] = data[i * 12 + 4]!;
      out[at + 7] = data[i * 12 + 5]!;
      out[at + 8] = data[i * 12 + 6]!;
      out[at + 9] = data[i * 12 + 7]!;
      out[at + 10] = data[i * 12 + 8]!;
      out[at + 11] = data[i * 12 + 9]!;
    }
    this.upload(this.cars, out, this.carCount, CAR_STRIDE);
  }

  // --- Frame ---------------------------------------------------------------

  private setCommonUniforms(
    target: Program,
    viewProj: Float32Array,
    width: number,
    height: number,
    tierBlend: number,
    eye: Float32Array,
  ): void {
    const {gl} = this;
    const {uniforms} = target;
    gl.useProgram(target.program);
    gl.uniformMatrix4fv(uniforms.at('uViewProj'), false, viewProj);
    gl.uniform2f(uniforms.at('uViewport'), width, height);
    gl.uniform1f(uniforms.at('uTierBlend'), tierBlend);
    gl.uniform1f(uniforms.at('uTime'), this.time);
    gl.uniform1f(uniforms.at('uFocusDistance'), this.focusDistance);
    gl.uniform3f(uniforms.at('uEye'), eye[0]!, eye[1]!, eye[2]!);
  }

  private readonly viewProj32 = new Float32Array(16);
  private readonly eye32 = new Float32Array(3);

  render(
    viewProj: Float64Array,
    width: number,
    height: number,
    tierBlend: number,
    eye?: Float64Array,
  ): void {
    const {gl} = this;
    for (let i = 0; i < 16; i++) this.viewProj32[i] = viewProj[i]!;
    if (eye) for (let i = 0; i < 3; i++) this.eye32[i] = eye[i]!;

    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    gl.viewport(0, 0, width, height);

    gl.enable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.depthMask(true);
    const [br, bg, bb] = this.background;
    gl.clearColor(br, bg, bb, 1);
    gl.clearDepth(1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    const common = (target: Program) =>
      this.setCommonUniforms(
        target,
        this.viewProj32,
        width,
        height,
        tierBlend,
        this.eye32,
      );

    // Carriages first, opaque, writing depth — everything after them is depth
    // tested against them, which is what makes structure occlude a train instead
    // of the other way round. Matches renderer.ts exactly.
    if (this.carCount > 0 && this.cars) {
      gl.disable(gl.BLEND);
      gl.depthFunc(gl.LESS);
      gl.depthMask(true);
      common(this.cars);
      gl.bindVertexArray(this.cars.vao);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 36, this.carCount);
    }

    // Everything from here on is translucent: test depth, never write it.
    gl.depthMask(false);
    gl.enable(gl.BLEND);
    gl.depthFunc(gl.LEQUAL);

    if (this.lineCount > 0 && this.lines) {
      // Premultiplied alpha, as the line fragment shader emits.
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      common(this.lines);
      gl.bindVertexArray(this.lines.vao);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, this.lineCount);
    }

    if (this.complexOpacity > 0.001 && this.xrayCount > 0 && this.xray) {
      // Additive: overlapping edges accumulate into a glow rather than fighting
      // over which is in front, so the pass needs no sorting.
      gl.blendFunc(gl.ONE, gl.ONE);
      common(this.xray);
      gl.bindVertexArray(this.xray.vao);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, this.xrayCount);
    }

    // Station markers and train dots are map symbols rather than objects in the
    // scene, so they ignore depth entirely.
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthFunc(gl.ALWAYS);

    if (this.stationCount > 0 && this.stations) {
      common(this.stations);
      gl.bindVertexArray(this.stations.vao);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, this.stationCount);
    }

    if (this.trainCount > 0 && this.trains) {
      common(this.trains);
      gl.bindVertexArray(this.trains.vao);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, this.trainCount);
    }

    gl.bindVertexArray(null);
  }
}
