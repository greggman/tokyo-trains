/**
 * WebGPU renderer for the network tier.
 *
 * There is deliberately no RHI abstraction yet. PLAN.md §2.5 calls for one so a
 * WebGL2 backend can follow, but an abstraction written against a single
 * implementation is an abstraction guessed at — the seams here (pipeline
 * creation, per-frame uniform upload, one draw call per pass) are where it will
 * be extracted once the second backend actually exists and can argue back.
 */
import type {F32, U32} from '../assets/stn.ts';
import linesWgsl from './shaders/lines.wgsl';
import trainsWgsl from './shaders/trains.wgsl';
import xrayWgsl from './shaders/xray.wgsl';
import stationsWgsl from './shaders/stations.wgsl';
import carsWgsl from './shaders/cars.wgsl';
import compositeWgsl from './shaders/composite.wgsl';

/** Matches the Camera struct: mat4 + vec2 + f32 + pad + vec3 eye + pad. */
const CAMERA_BYTES = 16 * 4 + 4 * 4 + 4 * 4;

/**
 * Depth state for the translucent passes.
 *
 * The main render pass carries a depth attachment because carriages are solid,
 * and WebGPU requires every pipeline used in a pass to match its attachment
 * state — a pipeline without a depth-stencil state is rejected outright, which
 * showed up as a completely blank map. These passes neither test nor write:
 * their ordering is the draw order, deliberately.
 */
const TRANSLUCENT_DEPTH: GPUDepthStencilState = {
  format: 'depth24plus',
  depthWriteEnabled: false,
  depthCompare: 'always',
};

/** Matches Part in xray.wgsl: vec4 colour + vec4 params. */
const PART_BYTES = 8 * 4;

/** Matches Style in lines.wgsl: vec4 colour + vec4 params. */
const STYLE_BYTES = 8 * 4;

export interface ComplexPart {
  subArea: string;
  category: string;
  indexOffset: number;
  indexCount: number;
  minY: number;
  maxY: number;
}

export interface ComplexGeometry {
  positions: F32;
  normals: F32;
  indices: U32;
  parts: ComplexPart[];
  /** Per part: linear rgb + unused alpha slot. */
  partColors: F32;
  /** Per part: baseAlpha, fresnelPower, fresnelAmount, emphasis. */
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

export class Renderer {
  private readonly device: GPUDevice;
  private readonly context: GPUCanvasContext;
  private readonly format: GPUTextureFormat;

  private readonly cameraBuffer: GPUBuffer;
  private readonly cameraData: F32 = new Float32Array(CAMERA_BYTES / 4);

  private linePipeline!: GPURenderPipeline;
  private lineBind!: GPUBindGroup;
  private segmentCount = 0;
  private highlightBuffer?: GPUBuffer;
  private highlightData: F32 = new Float32Array(0);

  /** Seconds since load, for time-varying effects like the legend pulse. */
  time = 0;

  private stationPipeline?: GPURenderPipeline;
  private stationBind?: GPUBindGroup;
  private stationCount = 0;

  private carPipeline?: GPURenderPipeline;
  private carBind?: GPUBindGroup;
  private carBuffer?: GPUBuffer;
  private carCapacity = 0;
  private carCount = 0;
  private depthTexture?: GPUTexture;

  private trainPipeline!: GPURenderPipeline;
  private trainBind!: GPUBindGroup;
  private trainBuffer!: GPUBuffer;
  private trainCapacity = 0;
  private trainCount = 0;

  private xrayPipeline?: GPURenderPipeline;
  private xrayBind?: GPUBindGroup;
  private xrayPosition?: GPUBuffer;
  private xrayNormal?: GPUBuffer;
  private xrayIndex?: GPUBuffer;
  private xrayParts?: GPUBuffer;
  private xrayPartData?: F32;
  private complexParts: ComplexPart[] = [];

  private compositePipeline?: GPURenderPipeline;
  // Explicitly `| undefined` rather than optional: exactOptionalPropertyTypes
  // forbids assigning undefined to an optional property, and this is cleared
  // whenever the render targets are resized.
  private compositeBind: GPUBindGroup | undefined;
  private accumTexture?: GPUTexture;
  private revealTexture?: GPUTexture;
  private targetWidth = 0;
  private targetHeight = 0;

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
      depthStencil: TRANSLUCENT_DEPTH,
    });

    const styleCount = this.max1(geometry.styleWidths.length);
    const styleData = new Float32Array((STYLE_BYTES / 4) * styleCount);
    for (let i = 0; i < styleCount; i++) {
      styleData.set(geometry.styleColors.subarray(i * 4, i * 4 + 4), i * 8);
      styleData[i * 8 + 4] = geometry.styleWidths[i] ?? 1;
    }

    this.segmentCount = geometry.segments.length;
    this.highlightData = new Float32Array(styleCount);
    this.highlightBuffer = this.device.createBuffer({
      size: Math.max(this.highlightData.byteLength, 4),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.device.queue.writeBuffer(this.highlightBuffer, 0, this.highlightData);

    this.lineBind = this.device.createBindGroup({
      layout: this.linePipeline.getBindGroupLayout(0),
      entries: [
        {binding: 0, resource: {buffer: this.cameraBuffer}},
        {binding: 1, resource: {buffer: this.storage(geometry.points)}},
        {binding: 2, resource: {buffer: this.storage(geometry.segments)}},
        {binding: 3, resource: {buffer: this.storage(geometry.segmentStyle)}},
        {binding: 4, resource: {buffer: this.storage(styleData)}},
        {binding: 5, resource: {buffer: this.highlightBuffer}},
        {binding: 6, resource: {buffer: this.storage(geometry.pointY)}},
      ],
    });
  }

  /** Highlight a set of line styles; pass an empty set to clear. */
  setHighlightedStyles(styles: Iterable<number>): void {
    if (!this.highlightBuffer) return;
    this.highlightData.fill(0);
    for (const i of styles) {
      if (i >= 0 && i < this.highlightData.length) this.highlightData[i] = 1;
    }
    this.device.queue.writeBuffer(this.highlightBuffer, 0, this.highlightData);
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
      vertex: {
        module,
        entryPoint: 'vs',
        buffers: [
          {
            arrayStride: 12,
            attributes: [{shaderLocation: 0, offset: 0, format: 'float32x3'}],
          },
          {
            arrayStride: 12,
            attributes: [{shaderLocation: 1, offset: 0, format: 'float32x3'}],
          },
        ],
      },
      fragment: {
        module,
        entryPoint: 'fs',
        targets: [
          {
            // accum: additive, so every fragment contributes regardless of order.
            format: 'rgba16float',
            blend: {
              color: {srcFactor: 'one', dstFactor: 'one'},
              alpha: {srcFactor: 'one', dstFactor: 'one'},
            },
          },
          {
            // revealage: multiplicative product of (1 - alpha).
            format: 'r16float',
            blend: {
              color: {srcFactor: 'zero', dstFactor: 'one-minus-src'},
              alpha: {srcFactor: 'zero', dstFactor: 'one-minus-src'},
            },
          },
        ],
      },
      // No culling: an x-ray wants both faces of every shell.
      primitive: {topology: 'triangle-list', cullMode: 'none'},
    });

    this.complexParts = geometry.parts;
    this.xrayPosition = this.vertexBuffer(geometry.positions);
    this.xrayNormal = this.vertexBuffer(geometry.normals);
    this.xrayIndex = this.device.createBuffer({
      size: geometry.indices.byteLength,
      usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
    });
    this.device.queue.writeBuffer(this.xrayIndex, 0, geometry.indices);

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
        {binding: 1, resource: {buffer: this.xrayParts}},
      ],
    });

    const compositeModule = this.device.createShaderModule({
      code: compositeWgsl,
    });
    this.compositePipeline = this.device.createRenderPipeline({
      layout: 'auto',
      vertex: {module: compositeModule, entryPoint: 'vs'},
      fragment: {
        module: compositeModule,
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
      data[i * 8 + 3] = 1;
      data[i * 8 + 4] = params[i * 4] ?? 0.2;
      data[i * 8 + 5] = params[i * 4 + 1] ?? 2;
      data[i * 8 + 6] = params[i * 4 + 2] ?? 0.8;
      data[i * 8 + 7] = params[i * 4 + 3] ?? 1;
    }
    if (this.xrayParts) this.device.queue.writeBuffer(this.xrayParts, 0, data);
  }

  private vertexBuffer(data: F32): GPUBuffer {
    const buffer = this.device.createBuffer({
      size: Math.max(data.byteLength, 4),
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    this.device.queue.writeBuffer(buffer, 0, data);
    return buffer;
  }

  private ensureTargets(width: number, height: number): void {
    if (this.targetWidth === width && this.targetHeight === height) return;
    this.accumTexture?.destroy();
    this.revealTexture?.destroy();
    this.accumTexture = this.device.createTexture({
      size: {width, height},
      format: 'rgba16float',
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    this.revealTexture = this.device.createTexture({
      size: {width, height},
      format: 'r16float',
      usage:
        GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    this.targetWidth = width;
    this.targetHeight = height;
    this.compositeBind = undefined;
  }

  private ensureDepth(width: number, height: number): GPUTexture {
    if (
      !this.depthTexture ||
      this.depthTexture.width !== width ||
      this.depthTexture.height !== height
    ) {
      this.depthTexture?.destroy();
      this.depthTexture = this.device.createTexture({
        size: {width, height},
        format: 'depth24plus',
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      });
    }
    return this.depthTexture;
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
    this.device.queue.writeBuffer(this.cameraBuffer, 0, this.cameraData);

    const drawComplex =
      this.complexOpacity > 0.001 &&
      this.xrayPipeline !== undefined &&
      this.complexParts.length > 0;

    const encoder = this.device.createCommandEncoder();

    if (drawComplex) {
      this.ensureTargets(width, height);
      const oit = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: this.accumTexture!.createView(),
            clearValue: {r: 0, g: 0, b: 0, a: 0},
            loadOp: 'clear',
            storeOp: 'store',
          },
          {
            // Cleared to 1: "nothing here yet", multiplied down by each fragment.
            view: this.revealTexture!.createView(),
            clearValue: {r: 1, g: 1, b: 1, a: 1},
            loadOp: 'clear',
            storeOp: 'store',
          },
        ],
      });
      oit.setPipeline(this.xrayPipeline!);
      oit.setBindGroup(0, this.xrayBind!);
      oit.setVertexBuffer(0, this.xrayPosition!);
      oit.setVertexBuffer(1, this.xrayNormal!);
      oit.setIndexBuffer(this.xrayIndex!, 'uint32');
      for (let i = 0; i < this.complexParts.length; i++) {
        const part = this.complexParts[i]!;
        if (part.indexCount === 0) continue;
        // firstInstance carries the part index: WebGPU has no push constants, and
        // this is cheaper than a bind group per part.
        oit.drawIndexed(part.indexCount, 1, part.indexOffset, 0, i);
      }
      oit.end();
    }

    // Carriages are the only solid geometry, so they are the only thing that
    // needs a depth buffer. It is attached to the whole pass and simply ignored
    // by the translucent pipelines, which do not declare a depth-stencil state.
    const depth = this.ensureDepth(width, height);
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: this.context.getCurrentTexture().createView(),
          clearValue: this.background,
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
      depthStencilAttachment: {
        view: depth.createView(),
        depthClearValue: 1,
        depthLoadOp: 'clear',
        depthStoreOp: 'store',
      },
    });

    if (this.segmentCount > 0) {
      pass.setPipeline(this.linePipeline);
      pass.setBindGroup(0, this.lineBind);
      pass.draw(6, this.segmentCount);
    }

    // Composite the x-ray over the map before trains, so a train at platform
    // level still reads through the structure above it.
    if (drawComplex && this.compositePipeline) {
      if (!this.compositeBind) {
        this.compositeBind = this.device.createBindGroup({
          layout: this.compositePipeline.getBindGroupLayout(0),
          entries: [
            {binding: 0, resource: this.accumTexture!.createView()},
            {binding: 1, resource: this.revealTexture!.createView()},
          ],
        });
      }
      pass.setPipeline(this.compositePipeline);
      pass.setBindGroup(0, this.compositeBind);
      pass.draw(3);
    }

    // Stations after the x-ray so a hub marker is never lost inside structure,
    // but before trains so a train at a platform reads as being *at* it.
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

    if (this.carCount > 0 && this.carPipeline && this.carBind) {
      pass.setPipeline(this.carPipeline);
      pass.setBindGroup(0, this.carBind);
      pass.draw(36, this.carCount);
    }

    pass.end();
    this.device.queue.submit([encoder.finish()]);
  }
}
