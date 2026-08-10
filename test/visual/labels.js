/**
 * Station-label harness.
 * Usage: node test/visual/labels.js <out.png> [distance] [ja|en] [filter] [dpr]
 *
 * `filter` ticks a company checkbox by visible name, so the label and line
 * filtering can be checked together.
 *
 * Defaults to deviceScaleFactor 2, deliberately. Labels are projected from a
 * canvas measured in device pixels but positioned with a CSS transform measured
 * in CSS pixels, and at dpr 1 those are the same number — so a bug that scatters
 * every label across the screen on a Retina display is invisible at dpr 1. It
 * also asserts each label sits near its own station dot, which a screenshot
 * alone would not catch when the offset happens to look plausible.
 */
import puppeteer from 'puppeteer';

const out = process.argv[2] ?? '/tmp/labels.png';
const distance = Number(process.argv[3] ?? 42000);
const language = process.argv[4] ?? 'en';
const filter = process.argv[5];
const dpr = Number(process.argv[6] ?? 2);

const browser = await puppeteer.launch();
const page = await browser.newPage();
await page.setViewport({width: 1280, height: 800, deviceScaleFactor: dpr});
const logs = [];
page.on('console', m => logs.push(`[${m.type()}] ${m.text()}`));
page.on('pageerror', e => logs.push(`PAGE ERROR: ${e.message}`));

await page.goto('http://localhost:8080/', {waitUntil: 'networkidle0'});
await new Promise(r => setTimeout(r, 2500));

// The disclaimer covers the map on load; dismiss it so the harness can drive
// the page exactly as a reader would after closing it.
await page.evaluate(() => document.querySelector('.about-dismiss')?.click());

if (language === 'ja') {
  await page.evaluate(() => document.querySelector('.lang input').click());
}

if (filter) {
  await page.evaluate(name => {
    for (const summary of document.querySelectorAll('.legend .op > summary')) {
      if (summary.querySelector('.op-name')?.textContent === name) {
        summary.querySelector('input').click();
        return;
      }
    }
    throw new Error(`no company named ${name}`);
  }, filter);
}

await page.evaluate(d => {
  const c = window.tsubway.camera;
  c.desired.distance = d;
  Object.assign(c.current, c.desired);
}, distance);
await new Promise(r => setTimeout(r, 1200));

// Every visible label must land within a few pixels of the station it names,
// in CSS pixels — which is what the DOM reports and what a viewer sees.
const check = await page.evaluate(() => {
  const canvas = document.querySelector('#view');
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  const c = window.tsubway.camera;
  const viewProj = c.computeViewProj(w / h);
  const eye = c.eye;

  // Project a world point the same way the label layer does.
  const project = (x, z) => {
    const cw = viewProj[3] * x + viewProj[11] * z + viewProj[15];
    if (cw <= 1e-6) return null;
    const cx = viewProj[0] * x + viewProj[8] * z + viewProj[12];
    const cy = viewProj[1] * x + viewProj[9] * z + viewProj[13];
    return [((cx / cw) * 0.5 + 0.5) * w, (0.5 - (cy / cw) * 0.5) * h];
  };

  const areas = window.tsubway.stationAreas;
  const out = [];
  for (const el of document.querySelectorAll('.station-label')) {
    if (el.style.display === 'none') continue;
    const rect = el.getBoundingClientRect();
    const lx = rect.left + rect.width / 2;
    const ly = rect.bottom;

    // Nearest station on screen that carries this exact text.
    let best = Infinity;
    for (const area of areas) {
      if (area.ja !== el.textContent && area.en !== el.textContent) continue;
      const p = project(area.x, area.z);
      if (!p) continue;
      const d = Math.hypot(p[0] - lx, p[1] - ly);
      if (d < best) best = d;
    }
    out.push({text: el.textContent, distance: Math.round(best), eye: eye[1]});
  }
  return out;
});

await page.screenshot({path: out});
console.log(
  `${check.length} labels at dpr ${dpr}: ` +
    check.map(c => c.text).slice(0, 24).join(', '),
);

// A label is drawn just above its dot, so a small offset is expected; anything
// beyond this is not pointing at the station any more.
// Two labels reading the same station is always wrong: the clustering radius
// splits Shinjuku and Tokyo in two, and the dedupe that collapses them once
// compared arrays by reference, which is silently always false.
const primaries = check.map(c => c.text);
const repeated = primaries.filter((p, i) => primaries.indexOf(p) !== i);
if (repeated.length) {
  console.error(`duplicate labels: ${[...new Set(repeated)].join(', ')}`);
  process.exitCode = 1;
}

const MAX_OFFSET_PX = 40;
const stray = check.filter(c => !(c.distance <= MAX_OFFSET_PX));
if (stray.length) {
  console.error(
    `${stray.length} labels are not near their station: ` +
      stray.map(c => `${c.text} ${c.distance}px`).join(', '),
  );
  process.exitCode = 1;
}
const noise = logs.filter(l => !l.startsWith('[log]'));
if (noise.length) console.log(noise.join('\n'));
await browser.close();
