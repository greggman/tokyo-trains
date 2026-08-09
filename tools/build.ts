import * as esbuild from 'esbuild';
import {join} from 'node:path';
import {ROOT} from './lib/paths.ts';

export const buildOptions: esbuild.BuildOptions = {
  entryPoints: [join(ROOT, 'src', 'main.ts')],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  outdir: join(ROOT, 'build'),
  sourcemap: true,
  // WGSL and GLSL are inlined as strings; there is no shader loader to maintain.
  loader: {'.wgsl': 'text', '.glsl': 'text'},
  logLevel: 'info',
};

if (import.meta.filename === process.argv[1]) {
  await esbuild.build({...buildOptions, minify: true});
}
