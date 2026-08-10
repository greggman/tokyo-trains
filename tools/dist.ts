/**
 * Assemble the publishable site into dist/.
 *
 * Only three things are served: the page, the bundle, and the asset files. This
 * exists rather than publishing the repository root because that root also holds
 * src/, tools/, data/ and node_modules, none of which belong on a web server.
 *
 * Everything the page references is document-relative, so dist/ works unchanged
 * at a domain root or under a project path like /tokyo-trains/.
 */
import {cp, mkdir, rm, readdir, stat, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import * as esbuild from 'esbuild';
import {ROOT, ASSETS} from './lib/paths.ts';
import {buildOptions} from './build.ts';
import {log, bytes} from './lib/http.ts';

const DIST = join(ROOT, 'dist');

async function directorySize(dir: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(dir, {withFileTypes: true})) {
    const path = join(dir, entry.name);
    total += entry.isDirectory()
      ? await directorySize(path)
      : (await stat(path)).size;
  }
  return total;
}

async function main(): Promise<void> {
  await rm(DIST, {recursive: true, force: true});
  await mkdir(DIST, {recursive: true});

  await esbuild.build({
    ...buildOptions,
    outdir: join(DIST, 'build'),
    minify: true,
    // No source map in the published bundle: it is larger than the code and
    // nothing consumes it there.
    sourcemap: false,
  });

  await cp(join(ROOT, 'index.html'), join(DIST, 'index.html'));
  await cp(ASSETS, join(DIST, 'assets'), {recursive: true});

  // GitHub Pages runs uploads through Jekyll by default, which silently drops
  // any file or directory whose name starts with an underscore. Nothing here
  // does today, but the failure mode is a missing asset with no error, so the
  // opt-out is worth the empty file.
  await writeFile(join(DIST, '.nojekyll'), '');

  log(`dist/ assembled — ${bytes(await directorySize(DIST))}`);
  for (const entry of await readdir(DIST, {withFileTypes: true})) {
    log(`  ${entry.name}${entry.isDirectory() ? '/' : ''}`);
  }
}

await main();
