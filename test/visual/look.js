/**
 * Point the camera at a world position and screenshot.
 * Usage: node test/visual/look.js <out.png> <x> <z> <distance> <pitch> [sec] [date]
 */
import puppeteer from 'puppeteer';
const [out, x, z, dist, pitch, sec, date] = process.argv.slice(2);
const browser = await puppeteer.launch();
const page = await browser.newPage();
await page.setViewport({width: 1280, height: 800});
page.on('pageerror', e => console.log('PAGEERROR:', e.message.slice(0, 200)));
await page.goto('http://localhost:8080/', {waitUntil: 'networkidle0'});
await new Promise(r => setTimeout(r, 2500));

// The disclaimer covers the map on load; dismiss it so the harness can drive
// the page exactly as a reader would after closing it.
await page.evaluate(() => document.querySelector('.about-dismiss')?.click());
if (date) {
  await page.evaluate(d => {
    const el = document.querySelector('.date');
    el.value = d; el.dispatchEvent(new Event('change', {bubbles: true}));
  }, date);
}
if (sec) {
  await page.evaluate(s => {
    const el = document.querySelector('.scrub');
    el.value = String(s); el.dispatchEvent(new Event('input', {bubbles: true}));
  }, Number(sec));
}
await page.evaluate(([x, z, dist, pitch]) => {
  const {camera} = window.tsubway;
  camera.snapTo({targetX: x, targetY: 0, targetZ: z, distance: dist, pitch, yaw: 0.6});
}, [Number(x), Number(z), Number(dist), Number(pitch)]);
await new Promise(r => setTimeout(r, 1500));
console.log(await page.evaluate(() => document.querySelector('.count')?.textContent));
await page.screenshot({path: out});
await browser.close();
