import puppeteer from 'puppeteer';
const browser = await puppeteer.launch({headless: true,
  args: ['--enable-unsafe-webgpu','--enable-features=Vulkan','--use-angle=metal']});
const page = await browser.newPage();
await page.setViewport({width: 1280, height: 800});
await page.goto('http://localhost:8080/', {waitUntil: 'networkidle0'});
await new Promise(r => setTimeout(r, 3000));
const stats = await page.evaluate(() => new Promise(resolve => {
  const times = []; let last = performance.now(); let n = 0;
  const tick = () => {
    const now = performance.now(); times.push(now - last); last = now;
    if (++n < 180) requestAnimationFrame(tick);
    else {
      times.sort((a,b)=>a-b);
      resolve({median: times[90], p95: times[171], max: times[179],
               count: document.querySelector('.count')?.textContent});
    }
  };
  requestAnimationFrame(tick);
}));
console.log(JSON.stringify(stats, null, 2));
await browser.close();
