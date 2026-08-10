import puppeteer from 'puppeteer';
const b = await puppeteer.launch();
const p = await b.newPage();
await p.setViewport({width: 1280, height: 800});
p.on('pageerror', e => console.log('PAGEERROR:', e.message.slice(0, 200)));
await p.goto('http://localhost:8080/', {waitUntil: 'networkidle0'});
await new Promise(r => setTimeout(r, 2500));

// The disclaimer covers the map on load; dismiss it so the harness can drive
// the page exactly as a reader would after closing it.
await p.evaluate(() => document.querySelector('.about-dismiss')?.click());
await p.evaluate(() => document.querySelector('.focus-complex').click());
await new Promise(r => setTimeout(r, 2500));
const stats = await p.evaluate(() => new Promise(res => {
  const t = []; let last = performance.now(); let n = 0;
  const tick = () => { const now = performance.now(); t.push(now - last); last = now;
    if (++n < 150) requestAnimationFrame(tick);
    else { t.sort((a,b)=>a-b); res({median: t[75], p95: t[142], max: t[149]}); } };
  requestAnimationFrame(tick);
}));
console.log('complex zoom:', JSON.stringify(stats));
await p.evaluate(() => document.querySelector('.focus-network').click());
await new Promise(r => setTimeout(r, 2500));
const wide = await p.evaluate(() => new Promise(res => {
  const t = []; let last = performance.now(); let n = 0;
  const tick = () => { const now = performance.now(); t.push(now - last); last = now;
    if (++n < 150) requestAnimationFrame(tick);
    else { t.sort((a,b)=>a-b); res({median: t[75], p95: t[142], max: t[149]}); } };
  requestAnimationFrame(tick);
}));
console.log('network zoom:', JSON.stringify(wide));
await b.close();
