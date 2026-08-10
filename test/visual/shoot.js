/**
 * Screenshot harness. Runs against the dev server so what it captures is exactly
 * what a browser renders. Usage: node test/visual/shoot.js <out.png> [seconds]
 */
import puppeteer from 'puppeteer';

const out = process.argv[2] ?? '/tmp/tokyo-trains.png';
const setSec = process.argv[3];
const setDate = process.argv[4];
const focus = process.argv[5];

const browser = await puppeteer.launch();
const page = await browser.newPage();
await page.setViewport({width: 1280, height: 800, deviceScaleFactor: 1});

const logs = [];
page.on('console', m => logs.push(`[${m.type()}] ${m.text()}`));
page.on('pageerror', e => logs.push(`PAGE ERROR: ${e.message}`));

await page.goto('http://localhost:8080/', {waitUntil: 'networkidle0'});
await new Promise(r => setTimeout(r, 2500));

// The disclaimer covers the map on load; dismiss it so the harness can drive
// the page exactly as a reader would after closing it.
await page.evaluate(() => document.querySelector('.about-dismiss')?.click());

if (setDate !== undefined) {
  await page.evaluate(d => {
    const el = document.querySelector('.date');
    el.value = d;
    el.dispatchEvent(new Event('change', {bubbles: true}));
  }, setDate);
  await new Promise(r => setTimeout(r, 600));
}

if (focus === 'complex') {
  await page.evaluate(() => document.querySelector('.focus-complex').click());
  await new Promise(r => setTimeout(r, 2500));
}

if (setSec !== undefined) {
  await page.evaluate(s => {
    const el = document.querySelector('.scrub');
    el.value = String(s);
    el.dispatchEvent(new Event('input', {bubbles: true}));
  }, Number(setSec));
  await new Promise(r => setTimeout(r, 1200));
}

const status = await page.evaluate(() => ({
  boot: document.querySelector('#boot')?.textContent ?? '',
  bootVisible: getComputedStyle(document.querySelector('#boot')).display !== 'none',
  count: document.querySelector('.count')?.textContent ?? '',
  time: document.querySelector('.time')?.textContent ?? '',
  legend: [...document.querySelectorAll('.legend .entry .label')].map(e => e.textContent),
}));

console.log(JSON.stringify(status, null, 2));
if (logs.length) console.log('--- console ---\n' + logs.join('\n'));

await page.screenshot({path: out});
await browser.close();
