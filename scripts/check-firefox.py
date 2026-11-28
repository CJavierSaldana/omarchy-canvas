#!/usr/bin/env python3
"""Boot a deployed Omarchy Canvas desktop and click its GTK test app using real Firefox."""
import argparse
import base64
import json
import os
from pathlib import Path
import platform
import socket
import subprocess
import time
from urllib.error import URLError
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from urllib.request import Request, urlopen


def endpoint(url, **options):
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.netloc:
        raise ValueError("Supply an HTTP or HTTPS Pages URL.")
    query = dict(parse_qsl(parts.query, keep_blank_values=True))
    for k, v in options.items():
        if v is None:
            query.pop(k, None)
        else:
            query[k] = v
    return urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(query), ""))


class Driver:
    def __init__(self, port):
        self.url = f"http://127.0.0.1:{port}"
        self.session = ""

    def request(self, method, path, body=None):
        data = None if body is None else json.dumps(body).encode()
        req = Request(self.url + path, data, {"Content-Type": "application/json"}, method=method)
        with urlopen(req, timeout=95) as response:
            return json.load(response)["value"]

    def cmd(self, method, path, body=None):
        return self.request(method, "/session/" + self.session + path, body)

    def js(self, script, *args):
        return self.cmd("POST", "/execute/sync", {"script": script, "args": args})

    def click(self, point):
        self.cmd("POST", "/actions", {"actions": [{
            "type": "pointer", "id": "mouse", "parameters": {"pointerType": "mouse"},
            "actions": [
                {"type": "pointerMove", "origin": "viewport", "x": point[0], "y": point[1], "duration": 0},
                {"type": "pointerDown", "button": 0}, {"type": "pointerUp", "button": 0},
            ],
        }]})


FEATURES = """
const gfx = new OffscreenCanvas(8, 8).getContext('webgl2');
const result = {jspi: typeof WebAssembly.Suspending === 'function' && typeof WebAssembly.promising === 'function',
                webgl2: !!gfx, isolated: crossOriginIsolated, userAgent: navigator.userAgent,
                launcher: document.querySelector('script[src*="/src/start.mjs"]')?.getAttribute('src')};
if (gfx) {
  const dbg = gfx.getExtension('WEBGL_debug_renderer_info');
  result.renderer = dbg ? gfx.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gfx.getParameter(gfx.RENDERER);
  gfx.getExtension('WEBGL_lose_context')?.loseContext();
}
return result;
"""
STATE = """
const panel = document.querySelector('#launch-panel');
const status = document.querySelector('#status');
return {state: panel?.dataset.state, ready: panel ? panel.hidden && !!status : status?.hidden,
  message: status?.textContent, picker: document.querySelector('#picker')?.hidden === false,
  isolated: crossOriginIsolated, title: document.title};
"""
FRAME = """
const canvas = document.querySelector('#screen');
if (!canvas || !canvas.width || !canvas.height) return {};
const {width:w, height:h} = canvas;
const pixels = canvas.getContext('2d').getImageData(0, 0, w, h).data;
const colors = new Set();
for (let y = 0; y < h; y += Math.max(1, Math.floor(h/32)))
  for (let x = 0; x < w; x += Math.max(1, Math.floor(w/48))) {
    const p=(y*w+x)*4;
    colors.add((pixels[p]>>3)*1024 + (pixels[p+1]>>3)*32 + (pixels[p+2]>>3));
  }
// The real guest app draws a 270×94 scale-1 label. Find its solid rows,
// allowing for the text and border. Its button is 14 px below the label.
const rgb = arguments[0];
let left=w, right=0, top=h, bottom=0, rows=0;
for (let y=0; y<h; y+=3) {
  let start=-1;
  for (let x=0; x<w+2; x+=2) {
    const i=(y*w+x)*4;
    const hit=x<w && Math.abs(pixels[i]-rgb[0])<7 && Math.abs(pixels[i+1]-rgb[1])<7 && Math.abs(pixels[i+2]-rgb[2])<7;
    if(hit && start<0) start=x;
    if(!hit && start>=0) {
      if(x-start>=175 && x-start<=295) {
        left=Math.min(left,start); right=Math.max(right,x-2);
        top=Math.min(top,y); bottom=Math.max(bottom,y); rows++;
      }
      start=-1;
    }
  }
}
const result={colors:colors.size, width:w, height:h};
if(rows>=12 && bottom-top>=65 && bottom-top<=105 && right-left<=295) {
  const r=canvas.getBoundingClientRect();
  result.button=[Math.round(r.left+(left+right)/2*r.width/w), Math.round(r.top+(bottom+36)*r.height/h)];
}
return result;
"""


def collect_guest_logs(driver):
    command = r"""for f in /tmp/desktop-session.log /tmp/omarchy-shell.log /tmp/hyprland.log; do test -f "$f" && { echo "--- $f"; tail -c 2800 "$f"; }; done; for f in /home/omarchy-test/.cache/hyprland/hyprlandCrashReport*.txt; do test -f "$f" && { echo "--- $f"; head -c 2600 "$f"; tail -c 1300 "$f"; }; done; printf 'FIREFOX-DIAG-%s\n' DONE"""
    sent = driver.js("""
      const input = document.querySelector('#command'), form = document.querySelector('#shell');
      if (!input || !form || input.disabled) return false;
      input.value = arguments[0]; form.requestSubmit(); return true;
    """, command)
    if sent:
        for _ in range(15):
            if driver.js("return document.querySelector('#console')?.textContent.includes('FIREFOX-DIAG-DONE')"):
                break
            time.sleep(.5)


def save_diagnostics(driver, out, name):
    try:
        shot = driver.cmd("GET", "/screenshot")
        (out / (name + ".png")).write_bytes(base64.b64decode(shot))
        driver.js("const el=document.querySelector('#diagnostics'); if(el) el.open=true;")
        time.sleep(.3)
        if name == "desktop-failed":
            collect_guest_logs(driver)
        # Only read logs from this ephemeral test guest. Keep the browser page's own fatal state too.
        status = driver.js(STATE)
        logs = driver.js("return document.querySelector('#console')?.textContent || '';")
        (out / (name + "-console.txt")).write_text(json.dumps(status, indent=2) + "\n" + logs)
        return logs
    except Exception as exc:
        print("Could not collect page diagnostics:", exc, flush=True)
        return ""


def wait_for_desktop(driver, args, out, report):
    driver.cmd("POST", "/url", {"url": endpoint(args.url, diagnostics="1", app="click-test", shell=None, check=str(time.time_ns()))})
    report["initial_features"] = driver.js(FEATURES)
    print(json.dumps(report["initial_features"]), flush=True)
    if not report["initial_features"]["jspi"] or not report["initial_features"]["webgl2"]:
        raise RuntimeError("Firefox lacks JSPI or offscreen WebGL2 in this session.")
    end = time.monotonic() + args.timeout
    clicked = False
    last = None
    while time.monotonic() < end:
        state = driver.js(STATE)
        info = state.get("message")
        if info != last:
            print("Page:", info, flush=True)
            last = info
        if state.get("state") == "preview":
            driver.js("document.querySelector('#start-live').click()")
        if state.get("state") == "error" or state.get("picker") or any(s in (info or "").lower() for s in ("failed", "guest stopped", "trapped", "panic")):
            raise RuntimeError("Guest failed to start: " + str(state))
        if not state.get("ready"):
            time.sleep(1)
            continue
        report["desktop_isolated"] = state["isolated"]
        if not report["desktop_isolated"]:
            raise RuntimeError("The desktop did not enter cross-origin isolation.")
        frame = driver.js(FRAME, [255, 176, 107] if clicked else [32, 91, 155])
        if frame.get("colors", 0) > 8 and "first_frame" not in report:
            report["first_frame"] = frame
            print("Nonuniform guest canvas:", frame, flush=True)
        if "button" in frame and frame.get("colors", 0) > 8:
            if clicked:
                report["after_click"] = frame
                save_diagnostics(driver, out, "desktop-passed")
                return
            report["before_click"] = frame
            driver.click(frame["button"])
            clicked = True
            print("Clicked the guest GTK button", flush=True)
        time.sleep(.6)
    raise RuntimeError("Timed out waiting for the GTK response. Last page status: " + str(last))


def shell_diagnostic(driver, args, out, report):
    driver.cmd("POST", "/url", {"url": endpoint(args.url, shell="1", diagnostics="1", app=None)})
    end = time.monotonic() + min(90, args.timeout)
    report["shell_booted"] = False
    while time.monotonic() < end:
        ready = driver.js("return document.querySelector('#command')?.disabled === false")
        if ready:
            report["shell_booted"] = True
            break
        state = driver.js(STATE)
        if state.get("state") == "error":
            break
        time.sleep(1)
    save_diagnostics(driver, out, "shell-diagnostic")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("url")
    parser.add_argument("--geckodriver", default="geckodriver")
    parser.add_argument("--firefox", help="Path to the native Firefox executable.")
    parser.add_argument("--headless", action="store_true", help="Use Mozilla headless mode (CI uses a real Xvfb display).")
    parser.add_argument("--artifacts", type=Path, default=Path("firefox-results"))
    parser.add_argument("--timeout", type=int, default=300)
    args = parser.parse_args()
    out = args.artifacts.resolve()
    out.mkdir(parents=True, exist_ok=True)
    # The OS supplies a free port. The driver accepts loopback connections only.
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    driver = Driver(port)
    report = {"machine": platform.machine(), "system": platform.system(), "url": args.url}
    with (out / "geckodriver.log").open("w") as log:
        proc = subprocess.Popen([args.geckodriver, "--port", str(port)], stdout=log, stderr=subprocess.STDOUT,
                                env={**os.environ, "MINIDUMP_SAVE_PATH": str(out)})
        try:
            for _ in range(100):
                try:
                    driver.request("GET", "/status")
                    break
                except URLError:
                    if proc.poll() is not None:
                        raise RuntimeError("Geckodriver exited. See geckodriver.log.")
                    time.sleep(.1)
            options = {"args": ["-headless"] if args.headless else [],
                       "prefs": {"webgl.force-enabled": True}}
            if args.firefox:
                options["binary"] = args.firefox
            session = driver.request("POST", "/session", {"capabilities": {"alwaysMatch": {
                "browserName": "firefox", "moz:firefoxOptions": options, "pageLoadStrategy": "eager",
            }}})
            driver.session = session["sessionId"]
            report["browser"] = session["capabilities"]["browserVersion"]
            driver.cmd("POST", "/window/rect", {"width": 1280, "height": 820})
            try:
                wait_for_desktop(driver, args, out, report)
            except Exception as exc:
                report["error"] = str(exc)
                save_diagnostics(driver, out, "desktop-failed")
                try:
                    shell_diagnostic(driver, args, out, report)
                except Exception as shell_error:
                    report["shell_error"] = str(shell_error)
                raise
            report["passed"] = True
        finally:
            (out / "result.json").write_text(json.dumps(report, indent=2) + "\n")
            if driver.session:
                try:
                    driver.cmd("DELETE", "")
                except URLError:
                    pass
            proc.terminate()
            try:
                proc.wait(10)
            except subprocess.TimeoutExpired:
                proc.kill()
            print(json.dumps(report, indent=2), flush=True)


if __name__ == "__main__":
    main()
