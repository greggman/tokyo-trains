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

/**
 * A real mouse click, not `element.click()`.
 *
 * `HTMLElement.click()` dispatches with `detail === 0`, which is how a browser
 * reports keyboard activation — and the summary handler deliberately lets
 * keyboard activation through so a disclosure stays openable without a mouse.
 * Calling `.click()` here therefore tested the keyboard path while looking like
 * it tested the mouse one.
 */
const MOUSE = `(el) => el.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true, detail: 1}))`;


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
    if (row.querySelector('.label')?.textContent === 'Oedo Line') {
      row.querySelector('.label').dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true, detail: 1}));
      return;
    }
  }
});
await settle();
out.afterClickingLine = await desired();

const company = (what, part) =>
  page.evaluate(
    ([name, sel]) => {
      for (const d of document.querySelectorAll('.legend .op')) {
        if (d.querySelector('.op-name')?.textContent !== name) continue;
        d.querySelector(sel).dispatchEvent(
          new MouseEvent('click', {bubbles: true, cancelable: true, detail: 1}),
        );
        return d.open;
      }
      return null;
    },
    [what, part],
  );

// 3. Clicking the company NAME frames it and must not expand it.
out.openBefore = await page.evaluate(() => {
  for (const d of document.querySelectorAll('.legend .op')) {
    if (d.querySelector('.op-name')?.textContent === 'Keikyu Corporation') {
      return d.open;
    }
  }
  return null;
});
out.openAfterNameClick = await company('Keikyu Corporation', '.op-name');
await settle();
out.afterClickingCompany = await desired();

// 4. The twisty expands and must not move the camera.
out.openAfterTwisty = await company('Keikyu Corporation', '.twisty');
await settle();
out.afterTwisty = await desired();
// 5. The keyboard must still open a company. This is the case the mouse
// handler deliberately lets through, so it is the case that would be lost
// silently if that exception were ever tidied away.
out.openBeforeKeyboard = await page.evaluate(() => {
  for (const d of document.querySelectorAll('.legend .op')) {
    if (d.querySelector('.op-name')?.textContent === 'Keio Railway') return d.open;
  }
  return null;
});
out.openAfterKeyboard = await page.evaluate(() => {
  for (const d of document.querySelectorAll('.legend .op')) {
    if (d.querySelector('.op-name')?.textContent !== 'Keio Railway') continue;
    const summary = d.querySelector('summary');
    summary.focus();
    // detail 0 is how a browser reports Enter or Space on a focused element.
    summary.dispatchEvent(
      new MouseEvent('click', {bubbles: true, cancelable: true, detail: 0}),
    );
    return d.open;
  }
  return null;
});
await settle();
out.afterKeyboard = await desired();

out.ticked = await page.evaluate(() => [...document.querySelectorAll('.legend input')].filter(i=>i.checked).length);
console.log(JSON.stringify(out, null, 1));

const same = (a, b) => a.x === b.x && a.z === b.z && a.d === b.d;
const check = (name, ok) => console.log((ok ? 'PASS  ' : 'FAIL  ') + name);
check('ticking a line does not move the camera', same(out.start, out.afterTickingLine));
check('clicking a line frames it', !same(out.afterTickingLine, out.afterClickingLine));
check(
  'clicking a company name frames it',
  !same(out.afterClickingLine, out.afterClickingCompany),
);
check(
  'clicking a company name does not expand it',
  out.openAfterNameClick === out.openBefore,
);
check('the twisty expands it', out.openAfterTwisty !== out.openBefore);
check(
  'the twisty does not move the camera',
  same(out.afterClickingCompany, out.afterTwisty),
);
check('framing never ticks a box', out.ticked === 1);
check(
  'the keyboard still opens a company',
  out.openAfterKeyboard !== out.openBeforeKeyboard,
);
check(
  'the keyboard does not move the camera',
  same(out.afterTwisty, out.afterKeyboard),
);
if (errs.length) console.error('ERRORS', errs.join('|'));
await browser.close();
