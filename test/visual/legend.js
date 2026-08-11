/**
 * Legend behaviour: clicking a line or company frames it, ticking does not.
 *
 * Four interactions share two controls, and the failure mode is one stealing
 * the other's click — ticking a checkbox flying the camera away, or clicking a
 * name silently toggling the filter.
 */
import puppeteer from 'puppeteer';
const browser = await puppeteer.launch();
const page = await browser.newPage();
await page.setViewport({width: 1280, height: 800, deviceScaleFactor: 2});
const errs = [];
page.on('pageerror', e => errs.push(e.message));
await page.goto('http://localhost:8080/', {waitUntil: 'networkidle0'});
await new Promise(r => setTimeout(r, 3000));
await page.evaluate(() => document.querySelector('.about-dismiss')?.click());
await page.evaluate(() => { window.tsubway.clock.rate = 0; });
const desired = () => page.evaluate(() => {
  const d = window.tsubway.camera.desired;
  return {x: Math.round(d.targetX), z: Math.round(d.targetZ), d: Math.round(d.distance)};
});
const settle = () => new Promise(r => setTimeout(r, 400));

const out = {};
out.start = await desired();

// 1. Ticking a line checkbox must not move the camera.
await page.evaluate(() => {
  for (const row of document.querySelectorAll('.legend .entry')) {
    if (row.querySelector('.label')?.textContent === 'Oedo Line') { row.querySelector('input').click(); return; }
  }
});
await settle();
out.afterTickingLine = await desired();

// 2. Clicking a line name flies to it.
await page.evaluate(() => {
  for (const row of document.querySelectorAll('.legend .entry')) {
    if (row.querySelector('.label')?.textContent === 'Oedo Line') { row.querySelector('.label').click(); return; }
  }
});
await settle();
out.afterClickingLine = await desired();

// 3. Opening a company flies to it.
await page.evaluate(() => {
  for (const d of document.querySelectorAll('.legend .op')) {
    if (d.querySelector('.op-name')?.textContent === 'Keikyu Corporation') {
      if (!d.open) d.querySelector('summary').click();
      return;
    }
  }
});
await settle();
out.afterOpeningCompany = await desired();

// 4. Closing it must not.
await page.evaluate(() => {
  for (const d of document.querySelectorAll('.legend .op')) {
    if (d.querySelector('.op-name')?.textContent === 'Keikyu Corporation') {
      if (d.open) d.querySelector('summary').click();
      return;
    }
  }
});
await settle();
out.afterClosingCompany = await desired();
out.ticked = await page.evaluate(() => [...document.querySelectorAll('.legend input')].filter(i=>i.checked).length);
console.log(JSON.stringify(out, null, 1));

const same = (a, b) => a.x === b.x && a.z === b.z && a.d === b.d;
const check = (name, ok) => console.log((ok ? 'PASS  ' : 'FAIL  ') + name);
check('ticking a line does not move the camera', same(out.start, out.afterTickingLine));
check('clicking a line frames it', !same(out.afterTickingLine, out.afterClickingLine));
check('opening a company frames it', !same(out.afterClickingLine, out.afterOpeningCompany));
check('closing a company does not move the camera', same(out.afterOpeningCompany, out.afterClosingCompany));
check('framing never ticks a box', out.ticked === 1);
if (errs.length) console.error('ERRORS', errs.join('|'));
await browser.close();
