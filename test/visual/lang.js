/**
 * Language toggle harness.
 * Usage: node test/visual/lang.js <out.png> [ja|en] [browserLang]
 *
 * Checks the whole interface agrees: legend line names, legend operator names
 * and map labels must all be in the same script, which is the bug this exists
 * to catch. Also exercises the stored preference and the browser default.
 */
import puppeteer from 'puppeteer';

const out = process.argv[2] ?? '/tmp/lang.png';
const want = process.argv[3];
const browserLang = process.argv[4] ?? 'en-US';

const browser = await puppeteer.launch();
const page = await browser.newPage();
await page.setViewport({width: 1280, height: 800, deviceScaleFactor: 2});
await page.evaluateOnNewDocument(lang => {
  Object.defineProperty(navigator, 'languages', {get: () => [lang]});
  Object.defineProperty(navigator, 'language', {get: () => lang});
}, browserLang);

await page.goto('http://localhost:8080/', {waitUntil: 'networkidle0'});
await new Promise(r => setTimeout(r, 2500));
await page.evaluate(() => document.querySelector('.about-dismiss')?.click());

if (want) {
  await page.evaluate(w => {
    const box = document.querySelector('.lang input');
    if (box.checked !== (w === 'ja')) box.click();
  }, want);
  await new Promise(r => setTimeout(r, 400));
}

await page.evaluate(() => {
  const c = window.tsubway.camera;
  c.desired.distance = 9000;
  Object.assign(c.current, c.desired);
});
await new Promise(r => setTimeout(r, 1200));

// Every control must actually be on screen. A duplicate `#ui` rule once
// overrode `position: fixed` with `position: relative`, which collapsed the
// container to zero height and put the whole bottom-left panel — the language
// checkbox included — 83px above the top of the window. Nothing threw, the
// elements were visible and clickable to a script, and several screenshots went
// by without anyone noticing.
const offscreen = await page.evaluate(() => {
  const bad = [];
  for (const el of document.querySelectorAll('.panel, .attribution, .lang, .vtoggle')) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    if (r.top < 0 || r.left < 0 || r.bottom > innerHeight || r.right > innerWidth) {
      bad.push(`${el.className || el.id} at ${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}x${Math.round(r.height)}`);
    }
  }
  return bad;
});
if (offscreen.length) {
  console.error(`off-screen UI: ${offscreen.join('; ')}`);
  process.exitCode = 1;
}

const state = await page.evaluate(() => {
  const cjk = /[぀-ヿ㐀-鿿]/;
  const text = els => [...els].map(e => e.textContent.trim()).filter(Boolean);
  const lines = text(document.querySelectorAll('.legend .entry .label'));
  const operators = text(document.querySelectorAll('.legend .op-name'));
  const labels = text(
    [...document.querySelectorAll('.station-label')].filter(
      e => e.style.display !== 'none',
    ),
  );
  const script = list => ({
    ja: list.filter(t => cjk.test(t)).length,
    en: list.filter(t => !cjk.test(t)).length,
  });
  return {
    checkbox: document.querySelector('.lang input').checked,
    stored: localStorage.getItem('tsubway.language'),
    lines: script(lines),
    operators: script(operators),
    labels: script(labels),
    sampleLine: lines[0],
    sampleOperator: operators[0],
    sampleLabel: labels[0],
  };
});

await page.screenshot({path: out});

// A stored choice must survive a reload and must beat the browser's language,
// or the setting is not a setting.
await page.reload({waitUntil: 'networkidle0'});
await new Promise(r => setTimeout(r, 2500));
const afterReload = await page.evaluate(() => ({
  checkbox: document.querySelector('.lang input').checked,
  stored: localStorage.getItem('tsubway.language'),
}));
console.log(JSON.stringify({...state, afterReload}, null, 1));
if (state.stored && afterReload.checkbox !== state.checkbox) {
  console.error(
    `the stored choice did not survive a reload: was ${state.checkbox}, ` +
      `came back ${afterReload.checkbox}`,
  );
  process.exitCode = 1;
}

// The whole point of the toggle: every name on screen in one script. Checked
// both within each group and across them — the original bug was a legend that
// was internally consistent and disagreed with the map.
const groups = {lines: state.lines, operators: state.operators, labels: state.labels};
const scripts = new Set();
for (const [group, counts] of Object.entries(groups)) {
  const total = counts.ja + counts.en;
  if (!total) continue;
  const majority = Math.max(counts.ja, counts.en);
  if (majority / total < 0.9) {
    console.error(`${group} are mixed: ${counts.ja} Japanese, ${counts.en} romanised`);
    process.exitCode = 1;
  }
  scripts.add(counts.ja > counts.en ? 'ja' : 'en');
}
if (scripts.size > 1) {
  console.error(`the panel and the map disagree: ${[...scripts].join(' vs ')}`);
  process.exitCode = 1;
}
if (want && scripts.size === 1 && ![...scripts][0].startsWith(want)) {
  console.error(`asked for ${want} but got ${[...scripts][0]}`);
  process.exitCode = 1;
}
await browser.close();
