// esbuild's `text` loader turns these into string modules (see tools/build.ts).
declare module '*.wgsl' {
  const source: string;
  export default source;
}
declare module '*.glsl' {
  const source: string;
  export default source;
}
