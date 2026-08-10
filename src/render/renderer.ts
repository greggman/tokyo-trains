/**
 * The WebGPU renderer — the preferred backend, used whenever the browser can
 * give us an adapter and a device.
 *
 * renderer-gl.ts is the WebGL2 fallback and draws the same scene. Both implement
 * `Renderer` from api.ts; see the comment there for why the seam is at "what is
 * being drawn" rather than at the graphics API.
 */
import type {F32, U32} from '../assets/stn.ts';
import type {
  ComplexGeometry,
  ComplexPart,
  LineGeometry,
  Renderer as RendererApi,
} from './api.ts';
import linesWgsl from './shaders/lines.wgsl';
import trainsWgsl from './shaders/trains.wgsl';
import xrayWgsl from './shaders/xray.wgsl';
import stationsWgsl from './shaders/stations.wgsl';
import carsWgsl from './shaders/cars.wgsl';

/**
 * Matches the Camera struct: mat4 + vec2 + 2 f32 + vec3 eye + time + focus.
 *
 * Shaders that do not need the tail fields declare a shorter struct; a uniform
 * buffer larger than the struct bound to it is legal, so only xray.wgsl has to
 * know about focusDistance.
 */
const CAMERA_BYTES = 16 * 4 + 4 * 4 + 4 * 4 + 4 * 4;

/**
 * Depth state for the map symbols — station markers and train dots.
 *
 * They neither test nor write: a marker exists to be seen, and losing one inside
 * the structure it is marking would defeat the point. Everything that is an
 * object in the scene rather than a symbol over it uses XRAY_DEPTH instead.
 *
 * Note that a depth-stencil state is required even to ignore depth. WebGPU
 * rejects a pipeline whose attachment state does not match the pass's, and a
 * pipeline that simply omitted this rendered nothing at all.
 */
const TRANSLUCENT_DEPTH: GPUDepthStencilState = {
  format: 'depth24plus',
  depthWriteEnabled: false,
  depthCompare: 'always',
};

/**
 * Depth state for the x-ray.
 *
 * Tested but not written: structure is occluded by any carriage already in the
 * depth buffer — which is the whole fix for "trains are always in front" — while
 * still not occluding *itself*, so an additive edge drawing stays commutative and
 * needs no sorting.
 */
const XRAY_DEPTH: GPUDepthStencilState = {
  format: 'depth24plus',
  depthWriteEnabled: false,
  depthCompare: 'less-equal',
};

/**
 * Multisample count for every pipeline and attachment.
 *
 * Not a nicety here. The entire image is one- and two-pixel lines — track,
 * corridors, platform edges, wall ties — which is the worst case for aliasing:
 * unfiltered they crawl and sparkle under any camera movement. The WebGL2
 * backend gets this from `antialias: true` on the context; WebGPU has to be told.
 */
const SAMPLE_COUNT = 4;

/** Matches Part in xray.wgsl: vec4 colour + vec4 params. */
const PART_BYTES = 8 * 4;

/** Matches Style in lines.wgsl: vec4 colour + vec4 params. */
const STYLE_BYTES = 8 * 4;

export class Renderer implements RendererApi {
  private readonly device: GPUDevice;
  private readonly context: GPUCanvasContext;
  private readonly format: GPUTextureFormat;

  private readonly cameraBuffer: GPUBuffer;
  private readonly cameraData: F32 = new Float32Array(CAMERA_BYTES / 4);

  private linePipeline!: GPURenderPipeline;
  private lineBind!: GPUBindGroup;
  private segmentCount = 0;
  /**
   * Two floats per style: legend-hover pulse, and whether the style is shown at
   * all. Kept in one buffer because they change on the same events and are read
   * by the same shader; a second binding would buy nothing.
   */
  private styleFlagBuffer?: GPUBuffer;
  private styleFlagData: F32 = new Float32Array(0);

  /** Seconds since load, for time-varying effects like the legend pulse. */
  time = 0;

  /**
   * Roughly how far the camera is from what it is looking at, in metres.
   *
   * The x-ray's depth cue is measured against this rather than a fixed distance.
   * A constant reference is wrong at both ends: standing on a platform it fades
   * nothing, and looking at the whole complex it fades everything.
   */
  focusDistance = 1000;

  private stationPipeline?: GPURenderPipeline;
  private stationBind?: GPUBindGroup;
  private stationCount = 0;

  private carPipeline?: GPURenderPipeline;
  private carBind?: GPUBindGroup;
  private carBuffer?: GPUBuffer;
  private carCapacity = 0;
  private carCount = 0;
  private colorTexture?: GPUTexture;
  private depthTexture?: GPUTexture;

  private trainPipeline!: GPURenderPipeline;
  private trainBind!: GPUBindGroup;
  private trainBuffer!: GPUBuffer;
  private trainCapacity = 0;
  private trainCount = 0;

  private xrayPipeline?: GPURenderPipeline;
  private xrayBind?: GPUBindGroup;
  private xrayParts?: GPUBuffer;
  private xrayPartData?: F32;
  private xraySegmentCount = 0;
  private complexParts: ComplexPart[] = [];

  /** 0 hides the complex entirely, 1 shows it fully. Driven by camera distance. */
  complexOpacity = 0;

  /** Vertical exaggeration for complex geometry; see xray.wgsl. */
  verticalScale = 1;

  /** Background, linear RGB. Deliberately near-black so lines carry the image. */
  background: GPUColorDict = {r: 0.008, g: 0.012, b: 0.02, a: 1};

  private constructor(
    device: GPUDevice,
    context: GPUCanvasContext,
    format: GPUTextureFormat,
  ) {
    this.device = device;
    this.context = context;
    this.format = format;
    this.cameraBuffer = device.createBuffer({
      size: CAMERA_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }

  static async create(canvas: HTMLCanvasElement): Promise<Renderer> {
    if (!navigator.gpu)
      throw new Error('WebGPU is not available in this browser');
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error('no WebGPU adapter');
    const device = await adapter.requestDevice();

    const context = canvas.getContext('webgpu');
    if (!context) throw new Error('could not create a WebGPU canvas context');

    const format = navigator.gpu.getPreferredCanvasFormat();
    context.configure({device, format, alphaMode: 'opaque'});

    return new Renderer(device, context, format);
  }

  private storage(data: F32 | U32): GPUBuffer {
    const buffer = this.device.createBuffer({
      size: Math.max(data.byteLength, 4),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.device.queue.writeBuffer(buffer, 0, data);
    return buffer;
  }

  setLines(geometry: LineGeometry): void {
    const module = this.device.createShaderModule({code: linesWgsl});

    this.linePipeline = this.device.createRenderPipeline({
      layout: 'auto',
      vertex: {module, entryPoint: 'vs'},
      fragment: {
        module,
        entryPoint: 'fs',
        targets: [
          {
            format: this.format,
            // Premultiplied alpha: the shaders emit rgb already multiplied.
            blend: {
              color: {srcFactor: 'one', dstFactor: 'one-minus-src-alpha'},
              alpha: {srcFactor: 'one', dstFactor: 'one-minus-src-alpha'},
            },
          },
        ],
      },
      primitive: {topology: 'triangle-list'},
      // Track lines are in the scene, not on top of it: a carriage covers the
      // rail it is standing on.
      depthStencil: XRAY_DEPTH,
      multisample: {count: SAMPLE_COUNT},
    });

    const styleCount = this.max1(geometry.styleWidths.length);
    const styleData = new Float32Array((STYLE_BYTES / 4) * styleCount);
    for (let i = 0; i < styleCount; i++) {
      styleData.set(geometry.styleColors.subarray(i * 4, i * 4 + 4), i * 8);
      styleData[i * 8 + 4] = geometry.styleWidths[i] ?? 1;
    }

    this.segmentCount = geometry.segments.length;
    this.styleFlagData = new Float32Array(styleCount * 2);
    // Everything visible until told otherwise.
    for (let i = 0; i < styleCount; i++) this.styleFlagData[i * 2 + 1] = 1;
    this.styleFlagBuffer = this.device.createBuffer({
      size: Math.max(this.styleFlagData.byteLength, 4),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.device.queue.writeBuffer(this.styleFlagBuffer, 0, this.styleFlagData);

    this.lineBind = this.device.createBindGroup({
      layout: this.linePipeline.getBindGroupLayout(0),
      entries: [
        {binding: 0, resource: {buffer: this.cameraBuffer}},
        {binding: 1, resource: {buffer: this.storage(geometry.points)}},
        {binding: 2, resource: {buffer: this.storage(geometry.segments)}},
        {binding: 3, resource: {buffer: this.storage(geometry.segmentStyle)}},
        {binding: 4, resource: {buffer: this.storage(styleData)}},
        {binding: 5, resource: {buffer: this.styleFlagBuffer}},
        {binding: 6, resource: {buffer: this.storage(geometry.pointY)}},
      ],
    });
  }

  /** Highlight a set of line styles; pass an empty set to clear. */
  setHighlightedStyles(styles: Iterable<number>): void {
    if (!this.styleFlagBuffer) return;
    const count = this.styleFlagData.length / 2;
    for (let i = 0; i < count; i++) this.styleFlagData[i * 2] = 0;
    for (const i of styles) {
      if (i >= 0 && i < count) this.styleFlagData[i * 2] = 1;
    }
    this.device.queue.writeBuffer(this.styleFlagBuffer, 0, this.styleFlagData);
  }

  /** Show only these styles; pass null to show every style. */
  setVisibleStyles(styles: Set<number> | null): void {
    if (!this.styleFlagBuffer) return;
    const count = this.styleFlagData.length / 2;
    for (let i = 0; i < count; i++) {
      this.styleFlagData[i * 2 + 1] = styles === null || styles.has(i) ? 1 : 0;
    }
    this.device.queue.writeBuffer(this.styleFlagBuffer, 0, this.styleFlagData);
  }

  private max1(n: number): number {
    return n > 0 ? n : 1;
  }

  initTrains(capacity: number): void {
    const module = this.device.createShaderModule({code: trainsWgsl});
    this.trainPipeline = this.device.createRenderPipeline({
      layout: 'auto',
      vertex: {module, entryPoint: 'vs'},
      fragment: {
        module,
        entryPoint: 'fs',
        targets: [
          {
            format: this.format,
            blend: {
              color: {srcFactor: 'one', dstFactor: 'one-minus-src-alpha'},
              alpha: {srcFactor: 'one', dstFactor: 'one-minus-src-alpha'},
            },
          },
        ],
      },
      primitive: {topology: 'triangle-list'},
      depthStencil: TRANSLUCENT_DEPTH,
      multisample: {count: SAMPLE_COUNT},
    });

    this.trainCapacity = Math.max(capacity, 1);
    this.trainBuffer = this.device.createBuffer({
      // Two vec4 per train; see trains.wgsl.
      size: this.trainCapacity * 32,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.trainBind = this.device.createBindGroup({
      layout: this.trainPipeline.getBindGroupLayout(0),
      entries: [
        {binding: 0, resource: {buffer: this.cameraBuffer}},
        {binding: 1, resource: {buffer: this.trainBuffer}},
      ],
    });
  }

  /** `data` is vec4 per station area: x, z, line count, unused. */
  setStationAreas(data: F32): void {
    const module = this.device.createShaderModule({code: stationsWgsl});
    this.stationPipeline = this.device.createRenderPipeline({
      layout: 'auto',
      vertex: {module, entryPoint: 'vs'},
      fragment: {
        module,
        entryPoint: 'fs',
        targets: [
          {
            format: this.format,
            blend: {
              color: {srcFactor: 'one', dstFactor: 'one-minus-src-alpha'},
              alpha: {srcFactor: 'one', dstFactor: 'one-minus-src-alpha'},
            },
          },
        ],
      },
      primitive: {topology: 'triangle-list'},
      depthStencil: TRANSLUCENT_DEPTH,
      multisample: {count: SAMPLE_COUNT},
    });
    this.stationCount = data.length / 4;
    this.stationBind = this.device.createBindGroup({
      layout: this.stationPipeline.getBindGroupLayout(0),
      entries: [
        {binding: 0, resource: {buffer: this.cameraBuffer}},
        {binding: 1, resource: {buffer: this.storage(data)}},
      ],
    });
  }

  initCars(capacity: number): void {
    const module = this.device.createShaderModule({code: carsWgsl});
    this.carPipeline = this.device.createRenderPipeline({
      layout: 'auto',
      vertex: {module, entryPoint: 'vs'},
      fragment: {
        module,
        entryPoint: 'fs',
        targets: [{format: this.format}],
      },
      // Solid bodies, so they need real occlusion — unlike everything else here,
      // which is translucent and deliberately order-independent.
      primitive: {topology: 'triangle-list', cullMode: 'back'},
      depthStencil: {
        format: 'depth24plus',
        depthWriteEnabled: true,
        depthCompare: 'less',
      },
      multisample: {count: SAMPLE_COUNT},
    });

    this.carCapacity = Math.max(capacity, 1);
    this.carBuffer = this.device.createBuffer({
      // Three vec4 per carriage; see cars.wgsl.
      size: this.carCapacity * 48,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.carBind = this.device.createBindGroup({
      layout: this.carPipeline.getBindGroupLayout(0),
      entries: [
        {binding: 0, resource: {buffer: this.cameraBuffer}},
        {binding: 1, resource: {buffer: this.carBuffer}},
      ],
    });
  }

  /** Three vec4 per car; see cars.wgsl for the layout. */
  updateCars(data: F32, count: number): void {
    this.carCount = Math.min(count, this.carCapacity);
    if (this.carCount === 0 || !this.carBuffer) return;
    this.device.queue.writeBuffer(
      this.carBuffer,
      0,
      data.buffer,
      data.byteOffset,
      this.carCount * 48,
    );
  }

  /** Two vec4 per train; see trains.wgsl for the layout. */
  updateTrains(data: F32, count: number): void {
    this.trainCount = Math.min(count, this.trainCapacity);
    if (this.trainCount === 0) return;
    this.device.queue.writeBuffer(
      this.trainBuffer,
      0,
      data.buffer,
      data.byteOffset,
      this.trainCount * 32,
    );
  }

  setComplex(geometry: ComplexGeometry): void {
    const module = this.device.createShaderModule({code: xrayWgsl});

    this.xrayPipeline = this.device.createRenderPipeline({
      layout: 'auto',
      vertex: {module, entryPoint: 'vs'},
      fragment: {
        module,
        entryPoint: 'fs',
        targets: [
          {
            format: this.format,
            // Additive. Overlapping edges accumulate into a glow rather than
            // fighting over who is in front, which is what makes this pass
            // order-independent without any accumulation targets.
            blend: {
              color: {srcFactor: 'one', dstFactor: 'one'},
              alpha: {srcFactor: 'one', dstFactor: 'one'},
            },
          },
        ],
      },
      primitive: {topology: 'triangle-list'},
      depthStencil: XRAY_DEPTH,
      multisample: {count: SAMPLE_COUNT},
    });

    this.complexParts = geometry.parts;
    this.xraySegmentCount = geometry.segments.length;

    const count = Math.max(geometry.parts.length, 1);
    this.xrayPartData = new Float32Array((PART_BYTES / 4) * count);
    this.updateComplexStyles(geometry.partColors, geometry.partParams);

    this.xrayParts = this.device.createBuffer({
      size: this.xrayPartData.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.device.queue.writeBuffer(this.xrayParts, 0, this.xrayPartData);

    this.xrayBind = this.device.createBindGroup({
      layout: this.xrayPipeline.getBindGroupLayout(0),
      entries: [
        {binding: 0, resource: {buffer: this.cameraBuffer}},
        {binding: 1, resource: {buffer: this.storage(geometry.points)}},
        {binding: 2, resource: {buffer: this.storage(geometry.segments)}},
        {
          binding: 3,
          resource: {buffer: this.storage(geometry.segmentPart)},
        },
        {binding: 4, resource: {buffer: this.xrayParts}},
      ],
    });
  }

  /** Rewrite per-part colour and emphasis without rebuilding any geometry. */
  updateComplexStyles(colors: F32, params: F32): void {
    const data = this.xrayPartData;
    if (!data) return;
    const count = this.complexParts.length;
    for (let i = 0; i < count; i++) {
      data[i * 8] = colors[i * 4] ?? 1;
      data[i * 8 + 1] = colors[i * 4 + 1] ?? 1;
      data[i * 8 + 2] = colors[i * 4 + 2] ?? 1;
      data[i * 8 + 3] = colors[i * 4 + 3] ?? 1;
      data[i * 8 + 4] = params[i * 4] ?? 1.2;
      data[i * 8 + 5] = params[i * 4 + 1] ?? 1;
      data[i * 8 + 6] = params[i * 4 + 2] ?? 1;
      data[i * 8 + 7] = params[i * 4 + 3] ?? 0;
    }
    if (this.xrayParts) this.device.queue.writeBuffer(this.xrayParts, 0, data);
  }

  /**
   * The multisampled colour and depth targets, rebuilt on resize.
   *
   * With MSAA the swapchain texture is no longer drawn into directly; it becomes
   * the resolve target, and every pass writes to `colorTexture` instead.
   */
  private ensureTargets(
    width: number,
    height: number,
  ): {color: GPUTexture; depth: GPUTexture} {
    if (
      !this.colorTexture ||
      !this.depthTexture ||
      this.colorTexture.width !== width ||
      this.colorTexture.height !== height
    ) {
      this.colorTexture?.destroy();
      this.depthTexture?.destroy();
      this.colorTexture = this.device.createTexture({
        size: {width, height},
        format: this.format,
        sampleCount: SAMPLE_COUNT,
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      });
      this.depthTexture = this.device.createTexture({
        size: {width, height},
        format: 'depth24plus',
        sampleCount: SAMPLE_COUNT,
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      });
    }
    return {color: this.colorTexture, depth: this.depthTexture};
  }

  render(
    viewProj: Float64Array,
    width: number,
    height: number,
    tierBlend: number,
    eye?: Float64Array,
  ): void {
    for (let i = 0; i < 16; i++) this.cameraData[i] = viewProj[i]!;
    this.cameraData[16] = width;
    this.cameraData[17] = height;
    this.cameraData[18] = tierBlend;
    this.cameraData[19] = this.verticalScale;
    if (eye) {
      this.cameraData[20] = eye[0]!;
      this.cameraData[21] = eye[1]!;
      this.cameraData[22] = eye[2]!;
    }
    this.cameraData[23] = this.time;
    this.cameraData[24] = this.focusDistance;
    this.device.queue.writeBuffer(this.cameraBuffer, 0, this.cameraData);

    const drawComplex =
      this.complexOpacity > 0.001 &&
      this.xrayPipeline !== undefined &&
      this.xraySegmentCount > 0;

    const encoder = this.device.createCommandEncoder();

    // One pass, one depth buffer, drawn back-to-front by *category* rather than
    // by primitive — which is what finally gets trains and structure sorting
    // against each other instead of trains always winning.
    const {color, depth} = this.ensureTargets(width, height);
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: color.createView(),
          // The multisampled target is resolved into the swapchain and then has
          // no further use, so it is discarded rather than stored.
          resolveTarget: this.context.getCurrentTexture().createView(),
          clearValue: this.background,
          loadOp: 'clear',
          storeOp: 'discard',
        },
      ],
      depthStencilAttachment: {
        view: depth.createView(),
        depthClearValue: 1,
        depthLoadOp: 'clear',
        depthStoreOp: 'discard',
      },
    });

    // Carriages first. They are the only opaque geometry in the scene, so laying
    // them into the depth buffer up front is what lets every additive pass after
    // them be occluded correctly — a platform edge in front of a train draws over
    // it, a corridor behind one does not.
    if (this.carCount > 0 && this.carPipeline && this.carBind) {
      pass.setPipeline(this.carPipeline);
      pass.setBindGroup(0, this.carBind);
      pass.draw(36, this.carCount);
    }

    if (this.segmentCount > 0) {
      pass.setPipeline(this.linePipeline);
      pass.setBindGroup(0, this.lineBind);
      pass.draw(6, this.segmentCount);
    }

    if (drawComplex) {
      pass.setPipeline(this.xrayPipeline!);
      pass.setBindGroup(0, this.xrayBind!);
      pass.draw(6, this.xraySegmentCount);
    }

    // Stations and train dots are map symbols, not objects in the scene: they
    // deliberately ignore depth so a marker is never swallowed by structure.
    if (this.stationCount > 0 && this.stationPipeline && this.stationBind) {
      pass.setPipeline(this.stationPipeline);
      pass.setBindGroup(0, this.stationBind);
      pass.draw(6, this.stationCount);
    }

    if (this.trainCount > 0) {
      pass.setPipeline(this.trainPipeline);
      pass.setBindGroup(0, this.trainBind);
      pass.draw(6, this.trainCount);
    }

    pass.end();
    this.device.queue.submit([encoder.finish()]);
  }
}
