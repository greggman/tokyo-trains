/**
 * WebGPU renderer for the network tier.
 *
 * There is deliberately no RHI abstraction yet. PLAN.md §2.5 calls for one so a
 * WebGL2 backend can follow, but an abstraction written against a single
 * implementation is an abstraction guessed at — the seams here (pipeline
 * creation, per-frame uniform upload, one draw call per pass) are where it will
 * be extracted once the second backend actually exists and can argue back.
 */
import linesWgsl from './shaders/lines.wgsl';
import trainsWgsl from './shaders/trains.wgsl';

/** Matches the Camera struct in both shaders: mat4 + vec2 + f32 + pad. */
const CAMERA_BYTES = 16 * 4 + 4 * 4;

/** Matches Style in lines.wgsl: vec4 colour + vec4 params. */
const STYLE_BYTES = 8 * 4;

export interface LineGeometry {
  /** Interleaved ENU x,z. */
  points: Float32Array;
  /** Index of the first point of each segment. */
  segments: Uint32Array;
  /** Style index per segment. */
  segmentStyle: Uint32Array;
  /** Per style: linear rgb + alpha. */
  styleColors: Float32Array;
  /** Per style: width in pixels. */
  styleWidths: Float32Array;
}

export class Renderer {
  private readonly device: GPUDevice;
  private readonly context: GPUCanvasContext;
  private readonly format: GPUTextureFormat;

  private readonly cameraBuffer: GPUBuffer;
  private readonly cameraData = new Float32Array(CAMERA_BYTES / 4);

  private linePipeline!: GPURenderPipeline;
  private lineBind!: GPUBindGroup;
  private segmentCount = 0;

  private trainPipeline!: GPURenderPipeline;
  private trainBind!: GPUBindGroup;
  private trainBuffer!: GPUBuffer;
  private trainCapacity = 0;
  private trainCount = 0;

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

  private storage(data: ArrayBufferView): GPUBuffer {
    const buffer = this.device.createBuffer({
      size: Math.max(data.byteLength, 4),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.device.queue.writeBuffer(buffer, 0, data as BufferSource);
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
    });

    const styleCount = this.max1(geometry.styleWidths.length);
    const styleData = new Float32Array((STYLE_BYTES / 4) * styleCount);
    for (let i = 0; i < styleCount; i++) {
      styleData.set(geometry.styleColors.subarray(i * 4, i * 4 + 4), i * 8);
      styleData[i * 8 + 4] = geometry.styleWidths[i] ?? 1;
    }

    this.segmentCount = geometry.segments.length;
    this.lineBind = this.device.createBindGroup({
      layout: this.linePipeline.getBindGroupLayout(0),
      entries: [
        {binding: 0, resource: {buffer: this.cameraBuffer}},
        {binding: 1, resource: {buffer: this.storage(geometry.points)}},
        {binding: 2, resource: {buffer: this.storage(geometry.segments)}},
        {binding: 3, resource: {buffer: this.storage(geometry.segmentStyle)}},
        {binding: 4, resource: {buffer: this.storage(styleData)}},
      ],
    });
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
    });

    this.trainCapacity = Math.max(capacity, 1);
    this.trainBuffer = this.device.createBuffer({
      size: this.trainCapacity * 16,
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

  /** `data` is vec4 per train: x, z, packed colour, dwelling flag. */
  updateTrains(data: Float32Array, count: number): void {
    this.trainCount = Math.min(count, this.trainCapacity);
    if (this.trainCount === 0) return;
    this.device.queue.writeBuffer(
      this.trainBuffer,
      0,
      data.buffer,
      data.byteOffset,
      this.trainCount * 16,
    );
  }

  render(
    viewProj: Float64Array,
    width: number,
    height: number,
    tierBlend: number,
  ): void {
    for (let i = 0; i < 16; i++) this.cameraData[i] = viewProj[i]!;
    this.cameraData[16] = width;
    this.cameraData[17] = height;
    this.cameraData[18] = tierBlend;
    this.device.queue.writeBuffer(this.cameraBuffer, 0, this.cameraData);

    const encoder = this.device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: this.context.getCurrentTexture().createView(),
          clearValue: this.background,
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });

    if (this.segmentCount > 0) {
      pass.setPipeline(this.linePipeline);
      pass.setBindGroup(0, this.lineBind);
      pass.draw(6, this.segmentCount);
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
