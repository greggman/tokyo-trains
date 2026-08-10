/**
 * Station-label harness.
 * Usage: node test/visual/labels.js <out.png> [distance] [ja|en] [filter]
 *
 * `filter` ticks a company checkbox by visible name, so the label and line
 * filtering can be checked together.
 */
import puppeteer from 'puppeteer';

const out = process.argv[2] ?? '/tmp/labels.png';
const distance = Number(process.argv[3] ?? 42000);
const language = process.argv[4] ?? 'en';
const filter = process.argv[5];

const browser = await puppeteer.launch();
const page = await browser.newPage();
await page.setViewport({width: 1280, height: 800, deviceScaleFactor: 1});
const logs = [];
page.on('console', m => logs.push(`[${m.type()}] ${m.text()}`));
page.on('pageerror', e => logs.push(`PAGE ERROR: ${e.message}`));

await page.goto('http://localhost:8080/', {waitUntil: 'networkidle0'});
await new Promise(r => setTimeout(r, 2500));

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

const shown = await page.evaluate(() =>
  [...document.querySelectorAll('.station-label')]
    .filter(el => el.style.display !== 'none')
    .map(el => el.textContent),
);
await page.screenshot({path: out});
console.log(`${shown.length} labels: ${shown.slice(0, 24).join(', ')}`);
const noise = logs.filter(l => !l.startsWith('[log]'));
if (noise.length) console.log(noise.join('\n'));
await browser.close();
