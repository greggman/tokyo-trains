import * as esbuild from 'esbuild';
import {ROOT} from './lib/paths.ts';
import {buildOptions} from './build.ts';

const PORT = Number(process.env['PORT'] ?? 8080);

const ctx = await esbuild.context(buildOptions);
await ctx.watch();

const {hosts, port} = await ctx.serve({
  servedir: ROOT,
  port: PORT,
  fallback: 'index.html',
});

console.log(
  `tokyo-trains dev server on http://${hosts[0] ?? 'localhost'}:${port}`,
);
console.log('Rebuilds on save; reload the page to pick up changes.');
