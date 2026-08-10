/**
 * Force each backend in turn and shoot the same view, so the two can be compared
 * directly. Usage: node test/visual/backend.js <webgpu|webgl2> <out.png>
 */
import puppeteer from 'puppeteer';

const want = process.argv[2] ?? 'webgpu';
const out = process.argv[3] ?? '/tmp/backend.png';

const browser = await puppeteer.launch();
const page = await browser.newPage();
await page.setViewport({width: 1280, height: 800, deviceScaleFactor: 1});

const logs = [];
page.on('console', m => logs.push(`[${m.type()}] ${m.text()}`));
page.on('pageerror', e => logs.push(`PAGE ERROR: ${e.message}`));

// Hiding navigator.gpu is the only honest way to exercise the fallback: it makes
// the page take exactly the path a browser without WebGPU would.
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
if (backend !== want) {
  console.error(`expected ${want}, got ${backend}`);
  console.error(logs.join('\n'));
  await browser.close();
  process.exit(1);
}

await page.evaluate(s => {
  const el = document.querySelector('.scrub');
  el.value = String(s);
  el.dispatchEvent(new Event('input', {bubbles: true}));
}, 32400);
await new Promise(r => setTimeout(r, 400));

await page.evaluate(() => {
  const c = window.tsubway.camera;
  c.desired.targetX = 0;
  c.desired.targetY = -40;
  c.desired.targetZ = 0;
  c.desired.distance = 300;
  c.desired.pitch = 0.4;
  c.desired.yaw = 0.9;
  Object.assign(c.current, c.desired);
});
await new Promise(r => setTimeout(r, 1500));

await page.screenshot({path: out});
console.log(`${backend} -> ${out}`);
const noise = logs.filter(l => !l.startsWith('[log]'));
if (noise.length) console.log(noise.join('\n'));
await browser.close();
