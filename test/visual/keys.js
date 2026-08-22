/**
 * Drives real key events at the page and checks the camera pans.
 *
 * Held-key panning is a frame-loop behaviour, not a per-event one, so this has
 * to hold a key down over real frames rather than dispatch and measure. That is
 * also the only way to catch the thing most likely to break it: a key that
 * sticks down, or one the page swallows before the map sees it.
 */
import puppeteer from 'puppeteer';

const browser = await puppeteer.launch();
const page = await browser.newPage();
await page.setViewport({width: 900, height: 700});
page.on('pageerror', e => console.log('PAGEERROR:', e.message.slice(0, 200)));
await page.goto('http://localhost:8080/', {waitUntil: 'networkidle0'});
await new Promise(r => setTimeout(r, 2500));
await page.evaluate(() => document.querySelector('.about-dismiss')?.click());

const reset = () =>
  page.evaluate(() =>
    window.tsubway.camera.snapTo({
      targetX: 0, targetY: 0, targetZ: 0,
      distance: 4000, yaw: 0, pitch: 0.8,
    }),
  );
const desired = () => page.evaluate(() => ({...window.tsubway.camera.desired}));

/** Hold a key for a while and report how the orbit target moved. */
const hold = async (key, ms = 260) => {
  await reset();
  const before = await desired();
  await page.keyboard.down(key);
  await new Promise(r => setTimeout(r, ms));
  await page.keyboard.up(key);
  const after = await desired();
  return {
    dx: after.targetX - before.targetX,
    dy: after.targetY - before.targetY,
    dz: after.targetZ - before.targetZ,
    dyaw: after.yaw - before.yaw,
    dpitch: after.pitch - before.pitch,
    ratio: after.distance / before.distance,
  };
};

const out = {};
// Yaw 0 looks north, and north is -z, so W should decrease z and move nowhere
// in x. The others follow round.
out.w = await hold('w');
out.s = await hold('s');
out.d = await hold('d');
out.a = await hold('a');
out.up = await hold('ArrowUp');
out.right = await hold('ArrowRight');

// Diagonals must not travel faster than the axes, on either axis.
{
  await reset();
  const before = await desired();
  await page.keyboard.down('w');
  await page.keyboard.down('d');
  await new Promise(r => setTimeout(r, 260));
  await page.keyboard.up('w');
  await page.keyboard.up('d');
  const after = await desired();
  out.diagonal = Math.hypot(
    after.targetX - before.targetX,
    after.targetY - before.targetY,
    after.targetZ - before.targetZ,
  );
}
out.straight = Math.hypot(out.w.dx, out.w.dy, out.w.dz);

// Held long enough, it flies clean through the ground — the thing the wheel
// cannot do, since the wheel only ever winches in towards a target.
{
  await reset();
  await page.keyboard.down('w');
  await new Promise(r => setTimeout(r, 700));
  await page.keyboard.up('w');
  const after = await desired();
  out.belowGround = after.targetY;
  out.belowGroundRatio = after.distance / 4000;
}

// Speed follows zoom, or a step is invisible from orbit and a mile wide inside
// a station.
{
  await page.evaluate(() =>
    window.tsubway.camera.snapTo({
      targetX: 0, targetY: 0, targetZ: 0,
      distance: 40000, yaw: 0, pitch: 0.8,
    }),
  );
  const before = await desired();
  await page.keyboard.down('d');
  await new Promise(r => setTimeout(r, 260));
  await page.keyboard.up('d');
  const after = await desired();
  out.farStrafe = Math.abs(after.targetX - before.targetX);
}

// Released keys stop the camera.
{
  await reset();
  await page.keyboard.down('d');
  await new Promise(r => setTimeout(r, 150));
  await page.keyboard.up('d');
  await new Promise(r => setTimeout(r, 150));
  const a = await desired();
  await new Promise(r => setTimeout(r, 250));
  const b = await desired();
  out.driftAfterRelease = Math.abs(b.targetX - a.targetX);
}

// A focused text field keeps its keys.
{
  await reset();
  const before = await desired();
  await page.evaluate(() => {
    const input = document.createElement('input');
    input.id = 'probe';
    document.body.append(input);
    input.focus();
  });
  await page.keyboard.down('d');
  await new Promise(r => setTimeout(r, 260));
  await page.keyboard.up('d');
  const after = await desired();
  out.typingMoved = Math.hypot(
    after.targetX - before.targetX,
    after.targetZ - before.targetZ,
  );
  await page.evaluate(() => document.querySelector('#probe')?.remove());
}

// A ticked legend checkbox keeping focus must not deaden the map.
{
  await reset();
  const found = await page.evaluate(() => {
    const box = document.querySelector('#ui input[type=checkbox]');
    if (!box) return false;
    box.focus();
    return document.activeElement === box;
  });
  out.checkboxFound = found;
  const before = await desired();
  await page.keyboard.down('d');
  await new Promise(r => setTimeout(r, 260));
  await page.keyboard.up('d');
  const after = await desired();
  out.checkboxMoved = Math.hypot(
    after.targetX - before.targetX,
    after.targetZ - before.targetZ,
  );
}

// The disclaimer covers the map and scrolls; while it is up the keys are its.
{
  await reset();
  const before = await desired();
  await page.evaluate(() =>
    document.querySelector('#about')?.classList.remove('hidden'),
  );
  await page.keyboard.down('d');
  await new Promise(r => setTimeout(r, 260));
  await page.keyboard.up('d');
  const after = await desired();
  out.modalMoved = Math.hypot(
    after.targetX - before.targetX,
    after.targetZ - before.targetZ,
  );
  await page.evaluate(() =>
    document.querySelector('.about-dismiss')?.click(),
  );
  // ...and works again once it is dismissed.
  const mid = await desired();
  await page.keyboard.down('d');
  await new Promise(r => setTimeout(r, 260));
  await page.keyboard.up('d');
  const end = await desired();
  out.afterModalMoved = Math.hypot(
    end.targetX - mid.targetX,
    end.targetZ - mid.targetZ,
  );
}

console.log(JSON.stringify(out, null, 1));

const check = (name, ok) => console.log((ok ? 'PASS  ' : 'FAIL  ') + name);
const near = (a, b, tol) => Math.abs(a - b) < tol;

// W and S fly along the camera's z: the whole rig translates, so position
// changes and nothing else does. Reset pitch is 0.8 rad, looking down, so
// forward has a real downward component.
check('W flies forward along the camera z', out.w.dz < -100 && out.w.dy < -100);
check('S flies back along it', out.s.dz > 100 && out.s.dy > 100);
check(
  'flying keeps the camera rig rigid',
  near(out.w.ratio, 1, 1e-9) &&
    Math.abs(out.w.dyaw) < 1e-9 &&
    Math.abs(out.w.dpitch) < 1e-9,
);
check(
  'it goes anywhere, including under the ground',
  out.belowGround < -500 && near(out.belowGroundRatio, 1, 1e-9),
);
// Compared as directions, not distances: two separately timed key holds differ
// by however much the machine was busy, which says nothing about the axis.
{
  const unit = m => {
    const l = Math.hypot(m.dx, m.dy, m.dz);
    return [m.dx / l, m.dy / l, m.dz / l];
  };
  const w = unit(out.w);
  const b = unit(out.s);
  const dot = w[0] * b[0] + w[1] * b[1] + w[2] * b[2];
  check('W and S are opposite directions', near(dot, -1, 1e-6));
}
// Pitch is 0.8 rad at reset, so forward is (0, -sin .8, -cos .8): the descent
// and the northward run are in that ratio, which is the check that this really
// is the look vector and not a guess at it.
check(
  'forward is the look vector',
  near(out.w.dy / out.w.dz, Math.tan(0.8), 0.01),
);
check('D strafes east', out.d.dx > 100 && Math.abs(out.d.dz) < 1);
check('A strafes west', out.a.dx < -100 && Math.abs(out.a.dz) < 1);
check(
  'strafing stays level',
  near(out.d.ratio, 1, 1e-9) &&
    Math.abs(out.d.dpitch) < 1e-9 &&
    Math.abs(out.d.dy) < 1e-9,
);
check('ArrowUp matches W', near(out.up.dz, out.w.dz, Math.abs(out.w.dz) * 0.5));
check(
  'ArrowRight matches D',
  near(out.right.dx, out.d.dx, Math.abs(out.d.dx) * 0.5),
);
check('a diagonal is no faster than an axis', out.diagonal < out.straight * 1.15);
check(
  'speed scales with distance',
  out.farStrafe > Math.hypot(out.d.dx, out.d.dz) * 5,
);
check('releasing stops the camera', out.driftAfterRelease < 1);
check('a focused text field keeps its keys', out.typingMoved < 1);
check('a focused checkbox does not', out.checkboxFound && out.checkboxMoved > 100);
check('the disclaimer keeps the keys while it is up', out.modalMoved < 1);
check('dismissing it gives them back', out.afterModalMoved > 100);

await browser.close();
