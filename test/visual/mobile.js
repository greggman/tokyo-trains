import puppeteer from 'puppeteer';
const browser = await puppeteer.launch();
const page = await browser.newPage();
await page.setViewport({width: 390, height: 844, deviceScaleFactor: 2, hasTouch: true, isMobile: true});
page.on('pageerror', e => console.log('PAGEERROR:', e.message.slice(0, 200)));
await page.goto('http://localhost:8080/', {waitUntil: 'networkidle0'});
await new Promise(r => setTimeout(r, 2500));

// The disclaimer covers the map on load; dismiss it so the harness can drive
// the page exactly as a reader would after closing it.
await page.evaluate(() => document.querySelector('.about-dismiss')?.click());
const state = await page.evaluate(() => {
  const legend = document.querySelector('.legend');
  const r = legend.getBoundingClientRect();
  return {
    open: legend.open,
    legendHeightPct: Math.round((r.height / window.innerHeight) * 100),
    count: document.querySelector('.legend-count')?.textContent,
  };
});
console.log('collapsed by default:', JSON.stringify(state));
await page.screenshot({path: '/tmp/mobile-closed.png'});
await page.evaluate(() => { document.querySelector('.legend').open = true; });
await new Promise(r => setTimeout(r, 400));
const open = await page.evaluate(() => {
  const r = document.querySelector('.legend').getBoundingClientRect();
  return {legendHeightPct: Math.round((r.height / window.innerHeight) * 100)};
});
console.log('when expanded:', JSON.stringify(open));
await page.screenshot({path: '/tmp/mobile-open.png'});
await browser.close();
