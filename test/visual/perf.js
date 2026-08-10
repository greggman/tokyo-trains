/**
 * Frame-time harness. Usage: node test/visual/perf.js [webgpu|webgl2] [complex]
 *
 * The complex is the case worth measuring: ~20k structure segments plus every
 * visible train drawn as carriages, all in one frame.
 */
import puppeteer from 'puppeteer';

const want = process.argv[2] ?? 'webgpu';
const focus = process.argv[3];

const browser = await puppeteer.launch();
const page = await browser.newPage();
await page.setViewport({width: 1280, height: 800});

// Hiding navigator.gpu makes the page take exactly the path a browser without
// WebGPU would, rather than a special test-only path.
if (want === 'webgl2') {
  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(navigator, 'gpu', {value: undefined});
  });
}

await page.goto('http://localhost:8080/', {waitUntil: 'networkidle0'});
await new Promise(r => setTimeout(r, 3000));

// The disclaimer covers the map on load; dismiss it so the harness can drive
// the page exactly as a reader would after closing it.
await page.evaluate(() => document.querySelector('.about-dismiss')?.click());

const backend = await page.evaluate(() => window.tsubway?.backend);
if (backend !== want) throw new Error(`expected ${want}, got ${backend}`);

if (focus === 'complex') {
  await page.evaluate(() => document.querySelector('.focus-complex').click());
  await new Promise(r => setTimeout(r, 3000));
}
const stats = await page.evaluate(() => new Promise(resolve => {
  const times = []; let last = performance.now(); let n = 0;
  const tick = () => {
    const now = performance.now(); times.push(now - last); last = now;
    if (++n < 180) requestAnimationFrame(tick);
    else {
      times.sort((a,b)=>a-b);
      resolve({median: times[90], p95: times[171], max: times[179],
               count: document.querySelector('.count')?.textContent});
    }
  };
  requestAnimationFrame(tick);
}));
console.log(JSON.stringify({backend, focus: focus ?? 'network', ...stats}, null, 2));
await browser.close();
