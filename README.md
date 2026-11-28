# Omarchy Canvas

Run an ARM64 Omarchy desktop in a browser tab. Hyprland and Quickshell run inside Linux. The page forwards input and draws the guest display at the size of its canvas. The guest includes a small GTK click-test app.

[Open the desktop](https://cjaviersaldana.github.io/omarchy-canvas/) · [Try the GTK app](https://cjaviersaldana.github.io/omarchy-canvas/?app=click-test) · [Full image](https://cjaviersaldana.github.io/omarchy-canvas/?full) · [Image downloads](https://github.com/CJavierSaldana/omarchy-canvas/releases)

## Try the compact desktop

On a phone, the page shows a screenshot. Tap **Start live desktop** to load Linux. On a computer, Linux starts automatically.

The browser must support WebAssembly JavaScript Promise Integration (JSPI). The desktop requests at least 1 GiB of guest memory. In a 1 GiB guest, the optional AI usage widget stays off to leave memory for the shell and apps. The browser also needs memory for itself. It reads the compressed disk in parts as Linux needs them.

Keep the tab open during the first boot. The page shows the current stage and the elapsed time. If the desktop fails, open **Console** for the guest log. Select **Report on GitHub** to open a draft with the error and session details. You can edit the draft before you submit it. If Hyprland reports a graphics error, use **Try software rendering** to start a new session. You can also [open the Linux shell](https://cjaviersaldana.github.io/omarchy-canvas/?shell) to test Linux without the desktop.

The compact image includes Hyprland, Quickshell, a terminal, and a file manager. Open the app launcher and search for **Omarchy Click Test** to try keyboard and pointer input.

## Start the full desktop

Open the full-image link above. Download each file named `omarchy.erofs.part-*` from the linked release. Select all the parts in the page's file chooser. The files stay on your device. The loader verifies the blocks it reads. You can also select one combined EROFS file.

Click the canvas to give the guest the keyboard. Open the Omarchy menu to launch an app, or use the guest console to inspect startup messages. Add `?diagnostics` to show the console control after startup. Reloading the page starts a new guest session. The initial launch must load and execute ARM64 desktop code through WebAssembly.

## Use the display component

Use `src/display.mjs` in another browser application. Give the canvas an explicit CSS size. Pass an existing Unkernel VM with graphics enabled. The module imports `unkernel/web`. Install the pinned SDK when using a bundler. For plain HTML, map that import to the SDK URL as shown in `index.html`.

```js
import { attachDisplay } from './src/display.mjs';

const canvas = document.querySelector('canvas');
const display = attachDisplay(canvas, vm);
display.focus();
// Call this when the application removes the canvas.
display.dispose();
```

After input, the component draws the next completed GPU frame immediately. For animation, it combines notifications within each browser animation frame. An idle GPU display schedules no redraws. When the guest uses its software framebuffer, the component reuses a pixel buffer and checks the frame sequence when available. It forwards keyboard and pointer input and reports size changes. The desktop integration also updates Hyprland's monitor mode.

The project uses Unkernel's virgl/WebGL display path. The current guest sets Qt Quick to its software backend and GTK to Cairo. Faster display updates affect presentation. ARM64 execution, app startup, and guest-side rendering still contribute to response time.

### Measured response

On one Mac using the in-app browser at 1280 × 720, ten GTK button clicks took a median of 35.6 ms from pointer release to the first observed change in the canvas with animation-frame scheduling. A second ten-click run with immediate presentation measured 30.8 ms (21–121 ms). The earlier prototype measured 30.5 ms in a separate run. These small samples include compositor and guest time. They do not establish a general speedup. Set `immediateInput: false` in `attachDisplay` to compare both paths on your device.

## Run locally

Use Node.js 24 or later. Download the release parts to the project directory, then run the following commands on Linux or macOS.

```sh
mkdir -p build/images
cat omarchy.erofs.part-* > build/images/omarchy.erofs
npm ci
npm run build
npm start
```

Open [the local desktop](http://127.0.0.1:4190/). You can set `OMARCHY_IMAGE` to use an image at another path. The server binds to the loopback interface and serves disk byte ranges.

## Build and deploy

The image workflow verifies the official installer and the embedded root archive, restores the filesystem, installs the browser guest startup and test app, and builds a compressed EROFS image. It publishes the image in numbered parts with a manifest and checksums. The image build runs on Linux and needs about 30 GiB of free space. The workflow lists the required build tools.

Push a new `image-*` tag to start an image release. Set `image-tag.txt` on the default branch to the tag the site should use. A second Linux workflow selects packages for the compact desktop, boots the image in Node.js, and publishes it to the same release. The Pages workflow tests the renderer and the loader, builds the JavaScript site, and deploys to GitHub Pages. After publication, Firefox on Linux x86-64 and ARM64 boots the live desktop and clicks the GTK test app. Set the repository's Pages build source to GitHub Actions.

[Image workflow](.github/workflows/image.yml) · [Compact build](.github/workflows/demo.yml) · [Pages workflow](.github/workflows/pages.yml) · [License](LICENSE) · [Third-party software](NOTICE.md)
