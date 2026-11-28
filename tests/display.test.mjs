import assert from 'node:assert/strict';
import test from 'node:test';

import { attachDisplay, measureDisplay } from 'omarchy-canvas/display';
import { desktopMemoryOptions, guestMemoryFailure, kernelCPUOptions } from '../src/boot.mjs';

function surface(doc) {
  const canvas = new EventTarget();
  let captured;
  Object.assign(canvas, {
    ownerDocument: doc,
    box: { left: 10, top: 5, width: 100, height: 70 },
    paints: 0,
    focus() { this.focused = true; },
    getBoundingClientRect() { return this.box; },
    getContext() {
      return {
        createImageData: (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
        putImageData: () => { this.paints++; },
      };
    },
    hasAttribute: () => true,
    removeAttribute() {},
    toggleAttribute() {},
    setPointerCapture(id) { captured = id; },
    hasPointerCapture: id => captured === id,
    releasePointerCapture() { captured = undefined; },
  });
  return canvas;
}

function fixture() {
  const window = new EventTarget();
  const doc = new EventTarget();
  doc.defaultView = window;
  const frames = new Map();
  let id = 0;
  Object.assign(window, {
    AbortController, setTimeout, clearTimeout,
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame(callback) { frames.set(++id, callback); return id; },
    cancelAnimationFrame(key) { frames.delete(key); },
  });
  const sizes = [];
  const vm = { exited: new Promise(() => {}), updateDisplaySize: size => sizes.push(size) };
  return {
    vm, sizes, frames,
    canvas: () => surface(doc),
    tick() {
      const pending = [...frames.values()];
      frames.clear();
      for (const callback of pending) callback();
    },
  };
}

test('the desktop confirms a painted image after readiness and waits through black frames', async () => {
  for (const software of [false, true]) {
    const f = fixture();
    const canvas = f.canvas();
    const pixels = new Uint8Array(48 * 32 * 4);
    canvas.ownerDocument.createElement = () => ({
      getContext: () => ({ drawImage() {}, getImageData: () => ({ data: pixels }) }),
    });
    const mode = { width: 100, height: 70, seq: 1 };
    const gpu = { scanout: mode, onFrame: null, drawFrame: () => true };
    if (software) Object.assign(f.vm, { display: { mode }, frameSeq: 1, frame: data => ({ ...mode, data }) });
    else f.vm.gl = { gpu };
    const view = attachDisplay(canvas, f.vm);
    f.tick();
    let confirmed = false;
    const present = view.confirmFrame().then(() => { confirmed = true; });
    f.tick();
    await Promise.resolve();
    assert.equal(confirmed, false);
    function advance() {
      if (software) f.vm.frameSeq++;
      else { mode.seq++; gpu.onFrame(); }
      f.tick();
    }
    pixels.set([255, 255, 255, 255], (16 * 48 + 24) * 4); // cursor on a cleared screen
    advance();
    await Promise.resolve();
    assert.equal(confirmed, false);
    pixels.fill(64); // uniform gray surface
    advance();
    await Promise.resolve();
    assert.equal(confirmed, false);
    pixels.fill(160, 0, 48 * 3 * 4); // a bar with a still-flat desktop interior
    advance();
    await Promise.resolve();
    assert.equal(confirmed, false);
    pixels.fill(160, pixels.length / 2);
    advance();
    await present;
    view.dispose();
  }
});

test('a single CPU needs no shared memory and the phone CPU budget respects the browser', () => {
  const cpu = (changes) => kernelCPUOptions({ isPhone: false, threads: 8, hasWorker: true, ...changes });
  assert.deepEqual(cpu({}), { worker: true, cpus: 4 });
  assert.deepEqual(cpu({ isPhone: true }), { worker: true, cpus: 2 });
  assert.deepEqual(cpu({ threads: 1 }), { worker: true, cpus: 1 });
  assert.deepEqual(cpu({ smpBlocker: 'No shared memory' }), { worker: true, cpus: 1 });
  assert.deepEqual(cpu({ single: true }), { worker: true, cpus: 1 });
  assert.deepEqual(cpu({ hasWorker: false }), {});
});

test('the graphical guest maintains a 1 GiB floor and names a process killed by Linux', () => {
  assert.deepEqual(desktopMemoryOptions(512), { memoryMiB: 1024, memoryFallbackMiB: [1024] });
  assert.deepEqual(desktopMemoryOptions(2048), { memoryMiB: 2048, memoryFallbackMiB: [1024] });
  assert.equal(guestMemoryFailure('Memory: 492300K/524224K available'), undefined);
  assert.match(guestMemoryFailure('[34.34] Out of memory: Killed process 315 (quickshell) total-vm:543108kB'), /quickshell.*guest shell/);
  const other = 'Out of memory: Killed process 30 (background-job)';
  assert.equal(guestMemoryFailure(other, true), undefined);
  for (const app of ['Hyprland', 'quickshell']) {
    assert.match(guestMemoryFailure(other + '\nOut of memory: Killed process 22 (' + app + ')', true), /Close other tabs/);
  }
});

test('GPU presentations wake each canvas once and restore an existing GPU listener on disposal', () => {
  const f = fixture();
  let draws = 0;
  let originalNotifications = 0;
  const previous = () => { originalNotifications++; };
  const gpu = {
    onFrame: previous, scanout: { width: 100, height: 70, seq: 1, resource: 1 },
    drawFrame(ctx, force) { assert.equal(force, true); draws++; return true; },
  };
  f.vm.gl = { gpu };
  const a = attachDisplay(f.canvas(), f.vm);
  const b = attachDisplay(f.canvas(), f.vm);
  f.tick();
  assert.equal(draws, 2);
  assert.equal(f.frames.size, 0);
  gpu.onFrame();
  f.tick();
  assert.equal(draws, 2);
  gpu.scanout.seq++;
  gpu.onFrame();
  gpu.onFrame();
  assert.equal(f.frames.size, 2);
  f.tick();
  assert.equal(draws, 4);
  assert.equal(originalNotifications, 3);
  a.dispose();
  gpu.scanout.seq++;
  gpu.onFrame();
  f.tick();
  assert.equal(draws, 5);
  b.dispose();
  assert.equal(gpu.onFrame, previous);
  assert.equal(f.frames.size, 0);
});

test('the worker software path requests fresh frames without copying unchanged pixels', () => {
  const f = fixture();
  const canvas = f.canvas();
  let requests = 0;
  Object.assign(f.vm, {
    display: { mode: { width: 123, height: 82 } }, frameSeq: 1,
    requestFrame: () => { requests++; }, frame: data => ({ data, width: 123, height: 82 }),
  });
  const ui = attachDisplay(canvas, f.vm, { input: false });
  f.tick();
  f.tick();
  assert.equal(canvas.paints, 1);
  assert.equal(requests, 1);
  f.vm.frameSeq++;
  f.tick();
  assert.equal(canvas.paints, 2);
  canvas.box.width = 439;
  assert.equal(ui.resize().width, 439);
  assert.equal(f.sizes.at(-1).width, 439);
  assert.equal(measureDisplay(canvas).height, 70);
  ui.dispose();
  assert.equal(f.frames.size, 0);
});

test('keyboard and absolute pointer input follow the CSS canvas and stop after disposal', () => {
  const f = fixture();
  const canvas = f.canvas();
  const moves = [], keys = [];
  let releases = 0;
  Object.assign(f.vm, {
    display: { mode: { width: 240, height: 190 } }, frame: () => null,
    evdev: {
      tabletOpen: true,
      moveTo: (...args) => moves.push(args), key: (...args) => keys.push(args), releaseAll: () => { releases++; },
    },
  });
  const ui = attachDisplay(canvas, f.vm);
  f.tick();
  const move = Object.assign(new Event('pointermove'), { isPrimary: true, clientX: 60, clientY: 40, buttons: 0 });
  canvas.dispatchEvent(move);
  assert.ok(moves[0][0] > .5 && moves[0][0] < .51);
  assert.ok(moves[0][1] > .5 && moves[0][1] < .51);
  canvas.dispatchEvent(Object.assign(new Event('keydown'), { code: 'KeyA' }));
  canvas.dispatchEvent(Object.assign(new Event('keyup'), { code: 'KeyA' }));
  assert.deepEqual(keys, [[30, true], [30, false]]);
  ui.focus();
  assert.equal(canvas.focused, true);
  ui.dispose();
  ui.dispose();
  canvas.dispatchEvent(move);
  assert.equal(moves.length, 1);
  assert.equal(releases, 1);
});

test('only a new completed GPU frame is presented immediately after an input event', () => {
  const f = fixture();
  const canvas = f.canvas();
  let drawn = 0;
  let bitmapReady = true;
  const gpu = {
    onFrame: undefined,
    scanout: { width: 100, height: 70, seq: 7, resource: 1 },
    drawFrame() { if (bitmapReady) drawn++; return bitmapReady; },
  };
  f.vm.gl = { gpu };
  f.vm.evdev = { tabletOpen: true, moveTo() {}, tabletButton() {}, releaseAll() {} };
  const view = attachDisplay(canvas, f.vm);
  f.tick();
  assert.equal(drawn, 1);
  const click = Object.assign(new Event('pointerup'), { isPrimary: true, clientX: 50, clientY: 35, buttons: 0 });
  canvas.dispatchEvent(click);
  // The KMS client switched buffers. No new bitmap was presented yet.
  gpu.scanout = { ...gpu.scanout, width: 120, resource: 2 };
  gpu.onFrame();
  f.tick();
  assert.equal(drawn, 1);
  assert.equal(canvas.width, 100);
  bitmapReady = false;
  gpu.scanout.seq++;
  gpu.onFrame();
  assert.equal(drawn, 1);
  bitmapReady = true;
  gpu.onFrame();
  assert.equal(drawn, 2);
  assert.equal(canvas.width, 120);
  assert.equal(f.frames.size, 0);
  gpu.scanout.seq++;
  gpu.onFrame();
  gpu.scanout.seq++;
  gpu.onFrame();
  assert.equal(drawn, 2);
  assert.equal(f.frames.size, 1);
  f.tick();
  assert.equal(drawn, 3);
  assert.equal(f.frames.size, 0);
  view.dispose();
});

test('immediateInput false keeps the latency comparison on the animation-frame path', () => {
  const f = fixture();
  const canvas = f.canvas();
  let draws = 0;
  const gpu = {
    onFrame: undefined, scanout: { width: 100, height: 70, seq: 1, resource: 1 },
    drawFrame() { draws++; return true; },
  };
  f.vm.gl = { gpu };
  f.vm.evdev = { key() {}, releaseAll() {} };
  const view = attachDisplay(canvas, f.vm, { immediateInput: false });
  f.tick();
  canvas.dispatchEvent(Object.assign(new Event('keyup'), { code: 'KeyA' }));
  gpu.scanout.seq++;
  gpu.onFrame();
  assert.equal(draws, 1);
  f.tick();
  assert.equal(draws, 2);
  assert.equal(f.frames.size, 0);
  view.dispose();
});
