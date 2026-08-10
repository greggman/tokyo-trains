import puppeteer from 'puppeteer';
const browser = await puppeteer.launch();
const page = await browser.newPage();
await page.setViewport({width: 1280, height: 800});
page.on('pageerror', e => console.log('PAGE ERROR:', e.message));
await page.goto('http://localhost:8080/', {waitUntil: 'networkidle0'});
await new Promise(r => setTimeout(r, 2500));

// The disclaimer covers the map on load; dismiss it so the harness can drive
// the page exactly as a reader would after closing it.
await page.evaluate(() => document.querySelector('.about-dismiss')?.click());

// Quiet-hours check: scrub to 02:00 (service sec 82800).
await page.evaluate(() => {
  const el = document.querySelector('.scrub');
  el.value = '82800';
  el.dispatchEvent(new Event('input', {bubbles: true}));
});
await new Promise(r => setTimeout(r, 600));
console.log(JSON.stringify(await page.evaluate(() => ({
  time: document.querySelector('.time').textContent,
  quiet: document.querySelector('.time').classList.contains('quiet'),
  count: document.querySelector('.count').textContent,
})), null, 1));

// Skip ahead.
await page.click('.skip');
await new Promise(r => setTimeout(r, 800));
console.log(JSON.stringify(await page.evaluate(() => ({
  afterSkip: document.querySelector('.time').textContent,
  day: document.querySelector('.day').textContent,
  quiet: document.querySelector('.time').classList.contains('quiet'),
  count: document.querySelector('.count').textContent,
})), null, 1));

// Hover a company group and screenshot mid-pulse.
const box = await page.evaluate(() => {
  const d = [...document.querySelectorAll('.op')].find(x =>
    x.querySelector('.op-name')?.textContent?.includes('東京地下鉄'));
  d.open = true;
  const r = d.getBoundingClientRect();
  return {x: r.x + 10, y: r.y + 6};
});
await page.mouse.move(box.x, box.y);
await new Promise(r => setTimeout(r, 900));
await page.screenshot({path: '/tmp/hover.png'});
console.log('hovered 東京地下鉄');
await browser.close();
