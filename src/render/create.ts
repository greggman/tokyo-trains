/**
 * Pick a backend.
 *
 * WebGPU is preferred and WebGL2 is the fallback, engaged only when WebGPU is
 * genuinely unavailable: no `navigator.gpu`, no adapter, or `requestDevice`
 * rejecting. `Renderer.create` distinguishes those three cases in the message it
 * throws — a browser without the API at all, a browser with the API but no usable
 * GPU (blocklisted driver, headless, software path disabled), and a browser that
 * had an adapter and still would not hand over a device — so the reason is
 * carried through rather than flattened into "WebGPU failed".
 *
 * The fallback has to be all-or-nothing at this point, before anything is drawn:
 * a canvas configured for one graphics API cannot be reconfigured for another, so
 * there is no recovering from a WebGPU failure that happens later.
 */
import {Renderer as WebgpuRenderer} from './renderer.ts';
import {GlRenderer} from './renderer-gl.ts';
import type {Backend, Renderer} from './api.ts';

export interface RendererChoice {
  renderer: Renderer;
  backend: Backend;
  /** Why WebGPU was not used, when it was not. */
  reason?: string;
}

export async function createRenderer(
  canvas: HTMLCanvasElement,
): Promise<RendererChoice> {
  try {
    return {renderer: await WebgpuRenderer.create(canvas), backend: 'webgpu'};
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    // Deliberately not swallowed: a machine that *should* have WebGPU and
    // silently ran on the fallback is a bug report nobody can act on.
    console.warn(`falling back to WebGL2 — ${reason}`);
    return {renderer: GlRenderer.create(canvas), backend: 'webgl2', reason};
  }
}
