import { domButtonToLinux, domCodeToLinux } from 'unkernel/web';

/** Measure a canvas in CSS pixels, preserving its aspect within virtio-GPU's EDID limits. */
export function measureDisplay(canvas) {
  const { width, height } = canvas.getBoundingClientRect();
  if (!width || !height) return null;
  const scale = Math.min(1, 4095 / Math.max(width, height), Math.sqrt((3840 * 2160) / (width * height)));
  return { width: Math.max(64, Math.round(width * scale)), height: Math.max(64, Math.round(height * scale)), dpi: 96 };
}

const gpuListeners = new WeakMap();

// Each GPU has one SDK callback. Keep an existing consumer and let several canvases watch it.
function subscribeGpu(gpu, listener) {
  if (!gpu || !('onFrame' in gpu)) return null;
  let group = gpuListeners.get(gpu);
  if (!group) {
    const previous = gpu.onFrame;
    const listeners = new Set();
    const dispatch = () => {
      try { previous?.call(gpu); } finally { for (const notify of listeners) notify(); }
    };
    group = { previous, listeners, dispatch };
    gpuListeners.set(gpu, group);
    gpu.onFrame = dispatch;
  }
  group.listeners.add(listener);
  return () => {
    group.listeners.delete(listener);
    if (!group.listeners.size) {
      if (gpu.onFrame === group.dispatch) gpu.onFrame = group.previous;
      gpuListeners.delete(gpu);
    }
  };
}

function attachInput(canvas, input, signal, beforeInput) {
  const win = canvas.ownerDocument.defaultView;
  const options = { signal };
  let buttons = 0;
  let captured;
  const heldKeys = new Set();
  const buttonCodes = [[1, 0], [2, 2], [4, 1], [8, 3], [16, 4]];
  const release = () => {
    buttons = 0;
    heldKeys.clear();
    input.releaseAll();
    if (captured !== undefined && canvas.hasPointerCapture(captured)) canvas.releasePointerCapture(captured);
    captured = undefined;
  };
  for (const type of ['keydown', 'keyup']) {
    canvas.addEventListener(type, (event) => {
      const key = domCodeToLinux(event.code);
      if (key === undefined) return;
      event.preventDefault();
      if (event.repeat) return;
      beforeInput();
      if (type === 'keydown') heldKeys.add(key);
      else heldKeys.delete(key);
      input.key(key, type === 'keydown');
      // macOS can omit a keyup for a key pressed while Command was held.
      if (type === 'keyup' && event.code.startsWith('Meta') && !event.metaKey) {
        for (const held of heldKeys) {
          if (![29, 42, 54, 56, 97, 100, 125, 126].includes(held)) {
            input.key(held, false);
            heldKeys.delete(held);
          }
        }
      }
    }, options);
  }
  const pointer = (event) => {
    if (!event.isPrimary) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    event.preventDefault();
    beforeInput();
    if (event.type === 'pointerdown') {
      canvas.focus({ preventScroll: true });
      canvas.setPointerCapture(event.pointerId);
      captured = event.pointerId;
    }
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    if (input.tabletOpen) {
      const x = Math.min(canvas.width - 1, Math.max(0, Math.floor((event.clientX - rect.left) * scaleX)));
      const y = Math.min(canvas.height - 1, Math.max(0, Math.floor((event.clientY - rect.top) * scaleY)));
      input.moveTo((x + .5) / canvas.width, (y + .5) / canvas.height);
    } else if (event.type === 'pointermove') {
      input.move(Math.round(event.movementX * scaleX), Math.round(event.movementY * scaleY));
    }
    for (const [bit, button] of buttonCodes) {
      if (!((buttons ^ event.buttons) & bit)) continue;
      const code = domButtonToLinux(button);
      if (code === undefined) continue;
      if (input.tabletOpen) input.tabletButton(code, Boolean(event.buttons & bit));
      else input.button(code, Boolean(event.buttons & bit));
    }
    buttons = event.buttons;
    if (event.type === 'pointerup' && !buttons) captured = undefined;
  };
  for (const type of ['pointermove', 'pointerdown', 'pointerup']) canvas.addEventListener(type, pointer, options);
  canvas.addEventListener('wheel', (event) => {
    event.preventDefault();
    const clicks = -Math.sign(event.deltaY);
    if (clicks) beforeInput();
    if (clicks && input.tabletOpen) input.tabletWheel(clicks);
    else if (clicks) input.wheel(clicks);
  }, { signal, passive: false });
  canvas.addEventListener('contextmenu', event => event.preventDefault(), options);
  for (const type of ['pointercancel', 'blur']) canvas.addEventListener(type, release, options);
  win.addEventListener('blur', release, options);
  return release;
}

/**
 * Attach an existing Unkernel VM to a canvas. Size the canvas with CSS using object-fit: fill.
 * options.initialSize is the mode passed to createKernel, if known. options.input defaults to true.
 * options.onResize(size) runs after a new display mode has been offered to the guest.
 * options.immediateInput defaults to true. Set it to false to draw all GPU frames on animation ticks.
 * confirmFrame() waits for a fresh draw of a visible guest image. Disposing leaves the VM running.
 */
export function attachDisplay(canvas, vm, { initialSize, input = true, onResize, immediateInput = true, onError } = {}) {
  const doc = canvas.ownerDocument;
  const win = doc.defaultView;
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) throw new Error('The canvas needs a 2D drawing context.');
  const controller = new win.AbortController();
  const { signal } = controller;
  const addTabIndex = input && !canvas.hasAttribute('tabindex');
  if (addTabIndex) canvas.tabIndex = 0;
  let requested = initialSize;
  let resizeTimer;
  let raf = null;
  let disposed = false;
  let visible = true;
  let renderer;
  let unsubscribe;
  let gpuSeq = -1;
  let image;
  let softwareSeq;
  let inputSeq;
  let confirmation;
  let sample;
  let forceDraw = false;
  const releaseInput = input && vm.evdev ? attachInput(canvas, vm.evdev, signal, () => {
    if (immediateInput) inputSeq = renderer?.scanout?.seq;
  }) : null;

  function requestPaint() {
    if (raf === null && !disposed && visible && !doc.hidden) raf = win.requestAnimationFrame(paint);
  }

  function onGpuFrame() {
    // Unkernel notifies both when a scanout changes and when a completed bitmap
    // arrives. Only a completed present increments seq. A mode change alone can
    // still expose the previous bitmap.
    const seq = inputSeq === undefined ? undefined : renderer.scanout?.seq;
    if (seq > 0 && seq !== inputSeq && visible && !doc.hidden && !disposed) {
      if (raf !== null) win.cancelAnimationFrame(raf);
      paint();
    } else {
      requestPaint();
    }
  }

  function paint() {
    raf = null;
    if (disposed) return;
    try { draw(); } catch (error) {
      dispose();
      if (onError) onError(error);
      else throw error;
    }
  }

  function checkPresentation() {
    if (!confirmation) return;
    // Inspect a small copy only while the boot screen is up. A cleared scanout is a real
    // frame but does not show the wallpaper or controls the guest reported as ready.
    if (!sample) {
      const thumbnail = doc.createElement('canvas');
      thumbnail.width = 48;
      thumbnail.height = 32;
      sample = thumbnail.getContext('2d', { willReadFrequently: true });
    }
    if (sample) {
      sample.drawImage(canvas, 0, 0, 48, 32);
      const pixels = sample.getImageData(0, 0, 48, 32).data;
      // The packaged wallpaper covers the interior. The clock, bar and dock
      // can appear at the edges while the wallpaper is still a solid color.
      const count = 38 * 24;
      const minimum = Math.ceil(count / 100);
      const colors = new Map();
      let lit = 0, mostCommon = 0;
      for (let y = 4; y < 28; y++) {
        for (let x = 5; x < 43; x++) {
          const i = (y * 48 + x) * 4;
          const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
          if (Math.max(r, g, b) > 8) lit++;
          // Quantize small channel differences so a flat surface stays flat.
          const color = (r >> 3) * 1024 + (g >> 3) * 32 + (b >> 3);
          const frequency = (colors.get(color) || 0) + 1;
          colors.set(color, frequency);
          mostCommon = Math.max(mostCommon, frequency);
        }
      }
      if (lit < minimum || count - mostCommon < minimum) return;
    }
    confirmation.resolve();
    confirmation = undefined;
    sample = undefined;
  }

  function draw() {
    const gpu = vm.gl?.gpu;
    if (gpu !== renderer) {
      unsubscribe?.();
      renderer = gpu;
      unsubscribe = subscribeGpu(gpu, onGpuFrame);
      gpuSeq = -1;
    }
    const scanout = gpu?.scanout;
    const mode = scanout ?? vm.display?.mode;
    canvas.toggleAttribute('data-guest-pointer', Boolean(mode && input && vm.evdev?.tabletOpen));
    if (!mode) {
      gpuSeq = -1;
      inputSeq = undefined;
      softwareSeq = undefined;
      requestPaint();
      return;
    }
    const resized = canvas.width !== mode.width || canvas.height !== mode.height;
    if (resized && (!scanout || (scanout.seq > 0 && (forceDraw || scanout.seq !== gpuSeq)))) {
      canvas.width = mode.width;
      canvas.height = mode.height;
    }
    if (scanout) {
      if (scanout.seq > 0 && (forceDraw || gpuSeq !== scanout.seq)) {
        // Force this canvas's copy. A second consumer can already have drawn the same SDK frame.
        if (gpu.drawFrame(context, true)) {
          gpuSeq = scanout.seq;
          forceDraw = false;
          if (inputSeq !== gpuSeq) inputSeq = undefined;
          checkPresentation();
        }
      }
      image = undefined;
      if (!unsubscribe) requestPaint();
      return;
    }
    gpuSeq = -1;
    inputSeq = undefined;
    if (!image || image.width !== mode.width || image.height !== mode.height) {
      image = context.createImageData(mode.width, mode.height);
      softwareSeq = undefined;
    }
    const seq = vm.frameSeq;
    if (forceDraw || resized || seq === undefined || seq !== softwareSeq) {
      const frame = vm.frame(image.data);
      if (frame && frame.width === mode.width && frame.height === mode.height) {
        if (frame.data !== image.data) image.data.set(frame.data);
        context.putImageData(image, 0, 0);
        softwareSeq = seq;
        forceDraw = false;
        checkPresentation();
      } else vm.requestFrame?.();
    } else vm.requestFrame?.();
    requestPaint();
  }

  function resize() {
    if (disposed) return;
    win.clearTimeout(resizeTimer);
    const size = measureDisplay(canvas);
    if (size && (size.width !== requested?.width || size.height !== requested?.height)) {
      requested = size;
      vm.updateDisplaySize(size);
      onResize?.(size);
    }
    return size;
  }
  function scheduleResize() {
    win.clearTimeout(resizeTimer);
    resizeTimer = win.setTimeout(resize, 180);
  }
  const observer = new win.ResizeObserver(scheduleResize);
  observer.observe(canvas);
  win.addEventListener('resize', scheduleResize, { signal });
  doc.addEventListener('visibilitychange', requestPaint, { signal });
  const intersection = win.IntersectionObserver && new win.IntersectionObserver(entries => {
    visible = entries[entries.length - 1].isIntersecting;
    if (visible) requestPaint();
    else if (raf !== null) {
      win.cancelAnimationFrame(raf);
      raf = null;
    }
  });
  intersection?.observe(canvas);
  requestPaint();
  resize();

  function dispose() {
    if (disposed) return;
    disposed = true;
    confirmation?.reject(new Error('The guest display closed before presenting the desktop.'));
    confirmation = undefined;
    sample = undefined;
    if (raf !== null) win.cancelAnimationFrame(raf);
    win.clearTimeout(resizeTimer);
    observer.disconnect();
    intersection?.disconnect();
    controller.abort();
    releaseInput?.();
    unsubscribe?.();
    if (addTabIndex) canvas.removeAttribute('tabindex');
    canvas.removeAttribute('data-guest-pointer');
  }
  vm.exited.then(dispose, dispose);
  function confirmFrame() {
    if (disposed) return Promise.reject(new Error('The guest display is closed.'));
    if (!confirmation) {
      let resolve, reject;
      const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
      confirmation = { promise, resolve, reject };
      forceDraw = true;
      requestPaint();
    }
    return confirmation.promise;
  }
  return { focus: () => { if (!disposed) canvas.focus({ preventScroll: true }); }, resize, dispose, confirmFrame };
}
