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

  // --- double tap and slide zooms ------------------------------------------
  const tap = (x, y) => {
    send('pointerdown', 1, x, y);
    send('pointerup', 1, x, y);
  };

  reset();
  before = snap();
  tap(450, 350);
  send('pointerdown', 1, 450, 350);
  send('pointermove', 1, 450, 450); // slide down
  send('pointerup', 1, 450, 450);
  out.doubleTapDownRatio = camera.desired.distance / before.distance;

  reset();
  before = snap();
  tap(450, 350);
  send('pointerdown', 1, 450, 350);
  send('pointermove', 1, 450, 250); // slide up
  send('pointerup', 1, 450, 250);
  out.doubleTapUpRatio = camera.desired.distance / before.distance;
  out.doubleTapPitchDelta = camera.desired.pitch - before.pitch;

  // A single tap followed by a slide must still pan, not zoom: the double tap
  // has to be two taps, not merely two touches.
  reset();
  before = snap();
  send('pointerdown', 1, 450, 350);
  send('pointermove', 1, 450, 450);
  send('pointerup', 1, 450, 450);
  out.singleDragRatio = camera.desired.distance / before.distance;
  out.singleDragMoved = Math.hypot(
    camera.desired.targetX - before.targetX,
    camera.desired.targetZ - before.targetZ,
  );

  // And a tap that lands somewhere else is a new tap, not the second half of a
  // double one.
  reset();
  before = snap();
  tap(200, 200);
  send('pointerdown', 1, 600, 500);
  send('pointermove', 1, 600, 600);
  send('pointerup', 1, 600, 600);
  out.farTapRatio = camera.desired.distance / before.distance;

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
check('double tap and slide down zooms in', result.doubleTapDownRatio > 1.4);
check('double tap and slide up zooms out', result.doubleTapUpRatio < 0.7);
check(
  'double-tap zoom does not tilt',
  Math.abs(result.doubleTapPitchDelta) < 0.001,
);
check('a lone drag still pans', result.singleDragMoved > 50);
check('a lone drag does not zoom', Math.abs(result.singleDragRatio - 1) < 0.01);
check(
  'a tap somewhere else does not arm the zoom',
  Math.abs(result.farTapRatio - 1) < 0.01,
);

// --- orbiting under the ground -------------------------------------------
// Shift-drag is the only way to get beneath the city, and the point of an x-ray
// is that a station stacked four levels deep reads differently from below.
const under = await page.evaluate(() => {
  const canvas = document.querySelector('#view');
  const {camera} = window.tsubway;
  canvas.setPointerCapture = () => {};
  camera.snapTo({
    targetX: 0, targetY: -12, targetZ: 0, distance: 900, yaw: 0.6, pitch: 0.26,
  });
  const send = (type, x, y) =>
    canvas.dispatchEvent(
      new PointerEvent(type, {
        pointerId: 1, clientX: x, clientY: y, pointerType: 'mouse',
        shiftKey: true, buttons: 1, bubbles: true, isPrimary: true,
      }),
    );
  send('pointerdown', 400, 250);
  for (let i = 1; i <= 30; i++) send('pointermove', 400, 250 - i * 10);
  send('pointerup', 400, 250 - 300);
  camera.update(1);
  const pitchUnder = camera.current.pitch;
  const eyeUnder = camera.eye[1];

  // Nothing degenerates anywhere in the range, including at the poles where the
  // view direction is parallel to the up vector lookAt is given.
  let worst = 0;
  let bad = 0;
  for (let p = -2; p <= 2; p += 0.02) {
    camera.snapTo({
      targetX: 0, targetY: 0, targetZ: 0, distance: 900, yaw: 0.6, pitch: p,
    });
    camera.update(0.016);
    const m = camera.computeViewProj(1.6);
    worst = Math.max(worst, Math.abs(camera.current.pitch));
    if ([...m, ...camera.eye].some(v => !Number.isFinite(v))) bad++;
  }
  return {pitchUnder, eyeUnder, worst, bad};
});

console.log(JSON.stringify(under, null, 1));
check('shift-drag gets below the horizon', under.pitchUnder < -0.5);
check('and puts the eye under the ground', under.eyeUnder < -100);
check('pitch clamps just short of straight up', under.worst < Math.PI / 2);
check('no pitch produces a broken matrix', under.bad === 0);

await browser.close();
