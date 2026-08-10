/**
 * Drives real PointerEvents at the canvas and checks the camera responds.
 * Touch gestures cannot be unit-tested — they are event sequences against a live
 * canvas — so this exercises them the way a finger would.
 */
import puppeteer from 'puppeteer';

const browser = await puppeteer.launch();
const page = await browser.newPage();
await page.setViewport({width: 900, height: 700, hasTouch: true});
page.on('pageerror', e => console.log('PAGEERROR:', e.message.slice(0, 200)));
await page.goto('http://localhost:8080/', {waitUntil: 'networkidle0'});
await new Promise(r => setTimeout(r, 2500));

// The disclaimer covers the map on load; dismiss it so the harness can drive
// the page exactly as a reader would after closing it.
await page.evaluate(() => document.querySelector('.about-dismiss')?.click());

const result = await page.evaluate(async () => {
  const canvas = document.querySelector('#view');
  const {camera} = window.tsubway;
  const snap = () => ({...camera.desired});

  const send = (type, id, x, y) =>
    canvas.dispatchEvent(
      new PointerEvent(type, {
        pointerId: id, clientX: x, clientY: y,
        pointerType: 'touch', bubbles: true, isPrimary: id === 1,
      }),
    );

  // Neutralise pointer capture, which jsdom-free Chrome honours but which we do
  // not need for synthetic events.
  canvas.setPointerCapture = () => {};
  canvas.releasePointerCapture = () => {};

  const reset = () => camera.snapTo({
    targetX: 0, targetY: 0, targetZ: 0, distance: 4000, yaw: 0, pitch: 0.8,
  });

  const out = {};

  // --- pinch to zoom -------------------------------------------------------
  reset();
  let before = snap();
  send('pointerdown', 1, 400, 350);
  send('pointerdown', 2, 500, 350);
  send('pointermove', 1, 300, 350);
  send('pointermove', 2, 600, 350);
  send('pointerup', 1, 300, 350);
  send('pointerup', 2, 600, 350);
  out.pinchOutRatio = camera.desired.distance / before.distance;

  reset();
  before = snap();
  send('pointerdown', 1, 300, 350);
  send('pointerdown', 2, 600, 350);
  send('pointermove', 1, 400, 350);
  send('pointermove', 2, 500, 350);
  send('pointerup', 1, 400, 350);
  send('pointerup', 2, 500, 350);
  out.pinchInRatio = camera.desired.distance / before.distance;

  // --- two-finger twist rotates -------------------------------------------
  reset();
  before = snap();
  send('pointerdown', 1, 400, 350);
  send('pointerdown', 2, 500, 350);
  send('pointermove', 1, 450, 300);   // rotate the pair ~90 degrees
  send('pointermove', 2, 450, 400);
  send('pointerup', 1, 450, 300);
  send('pointerup', 2, 450, 400);
  out.yawDelta = camera.desired.yaw - before.yaw;
  out.twistPitchDelta = camera.desired.pitch - before.pitch;

  // --- two-finger vertical drag tilts --------------------------------------
  reset();
  before = snap();
  send('pointerdown', 1, 400, 300);
  send('pointerdown', 2, 500, 300);
  send('pointermove', 1, 400, 400);
  send('pointermove', 2, 500, 400);
  send('pointerup', 1, 400, 400);
  send('pointerup', 2, 500, 400);
  out.tiltDelta = camera.desired.pitch - before.pitch;
  out.tiltYawDelta = camera.desired.yaw - before.yaw;
  out.tiltDistRatio = camera.desired.distance / before.distance;

  // --- one finger pans ------------------------------------------------------
  reset();
  before = snap();
  send('pointerdown', 1, 450, 350);
  send('pointermove', 1, 350, 300);
  send('pointerup', 1, 350, 300);
  out.panMoved = Math.hypot(
    camera.desired.targetX - before.targetX,
    camera.desired.targetZ - before.targetZ,
  );
  out.panPitchDelta = camera.desired.pitch - before.pitch;

  return out;
});

console.log(JSON.stringify(result, null, 1));

const check = (name, ok) => console.log((ok ? 'PASS  ' : 'FAIL  ') + name);
check('pinch out zooms in', result.pinchOutRatio < 0.6);
check('pinch in zooms out', result.pinchInRatio > 1.6);
check('twist rotates yaw', Math.abs(result.yawDelta) > 1.0);
check('twist does not tilt', Math.abs(result.twistPitchDelta) < 0.05);
check('two-finger drag tilts', Math.abs(result.tiltDelta) > 0.2);
check('tilt does not rotate', Math.abs(result.tiltYawDelta) < 0.01);
check('tilt does not zoom', Math.abs(result.tiltDistRatio - 1) < 0.05);
check('one finger pans', result.panMoved > 50);
check('pan does not tilt', Math.abs(result.panPitchDelta) < 0.001);

await browser.close();
