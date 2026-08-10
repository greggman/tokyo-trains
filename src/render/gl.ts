/**
 * The small amount of WebGL2 plumbing the backend needs, kept out of the way of
 * the drawing code.
 *
 * Nothing here tries to look like WebGPU. Compile a program, describe an
 * instanced buffer, cache uniform locations — that is the whole surface.
 */

export function compile(
  gl: WebGL2RenderingContext,
  vertexSource: string,
  fragmentSource: string,
  label: string,
): WebGLProgram {
  const program = gl.createProgram();
  for (const [type, source] of [
    [gl.VERTEX_SHADER, vertexSource],
    [gl.FRAGMENT_SHADER, fragmentSource],
  ] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader) ?? '';
      gl.deleteShader(shader);
      const kind = type === gl.VERTEX_SHADER ? 'vertex' : 'fragment';
      throw new Error(`${label} ${kind} shader failed to compile:\n${log}`);
    }
    gl.attachShader(program, shader);
    // Flagged for deletion now; it is freed when the program is.
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program) ?? '';
    gl.deleteProgram(program);
    throw new Error(`${label} program failed to link:\n${log}`);
  }
  return program;
}

/** One instanced float attribute: name, component count, offset in floats. */
export interface AttributeSpec {
  name: string;
  size: number;
  offset: number;
}

/**
 * A vertex array whose attributes all advance once per instance.
 *
 * Every draw in this renderer is a fixed handful of vertices repeated per
 * instance — six for a quad, thirty-six for a carriage — with no per-vertex data
 * at all. The vertex ID alone picks the corner. So an instanced buffer plus a
 * stride is the entire vertex setup, and there is never an index buffer.
 */
export function instancedVao(
  gl: WebGL2RenderingContext,
  program: WebGLProgram,
  buffer: WebGLBuffer,
  strideFloats: number,
  attributes: AttributeSpec[],
): WebGLVertexArrayObject {
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  for (const attr of attributes) {
    const location = gl.getAttribLocation(program, attr.name);
    // A location of -1 means the attribute was optimised out because the shader
    // never reads it. Skipping is correct; erroring would be a false alarm.
    if (location < 0) continue;
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(
      location,
      attr.size,
      gl.FLOAT,
      false,
      strideFloats * 4,
      attr.offset * 4,
    );
    gl.vertexAttribDivisor(location, 1);
  }
  gl.bindVertexArray(null);
  return vao;
}

/** Uniform locations by name, resolved once. */
export class Uniforms {
  private readonly locations = new Map<string, WebGLUniformLocation | null>();
  private readonly gl: WebGL2RenderingContext;
  private readonly program: WebGLProgram;

  // Written out rather than declared as parameter properties: this module is
  // imported by the test suite, which runs under Node's type-stripping loader,
  // and that rejects parameter properties outright.
  constructor(gl: WebGL2RenderingContext, program: WebGLProgram) {
    this.gl = gl;
    this.program = program;
  }

  at(name: string): WebGLUniformLocation | null {
    let location = this.locations.get(name);
    if (location === undefined) {
      location = this.gl.getUniformLocation(this.program, name);
      this.locations.set(name, location);
    }
    return location;
  }
}

/**
 * Split a combined shader file at its `//! VERTEX` / `//! FRAGMENT` markers.
 *
 * One file per program keeps the varyings that have to agree between the two
 * stages next to each other, which is where they actually drift.
 */
export function splitShaderSource(
  source: string,
  label: string,
): [string, string] {
  const vertexAt = source.indexOf('//! VERTEX');
  const fragmentAt = source.indexOf('//! FRAGMENT');
  if (vertexAt < 0 || fragmentAt < 0 || fragmentAt < vertexAt) {
    throw new Error(`${label}: missing //! VERTEX or //! FRAGMENT marker`);
  }
  const version = '#version 300 es\n';
  return [
    version + source.slice(vertexAt + '//! VERTEX'.length, fragmentAt),
    version + source.slice(fragmentAt + '//! FRAGMENT'.length),
  ];
}
