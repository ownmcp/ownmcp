import json
import os
import pathlib
import queue
import subprocess
import tempfile
import threading
import time

binary = (pathlib.Path(os.environ.get("CARGO_TARGET_DIR", "target")) / "debug" / "ownmcp").resolve()
patch = pathlib.Path("src-tauri/src/probe.js")
original = patch.read_text()
assert '  let drags = 0;' in original
instrument = '''  let drags = 0;
  const reviewerReads = [];
  const reviewerFocus = [];
  window.addEventListener("focus", () => reviewerFocus.push(performance.now()));'''
if os.environ.get("OWNMCP_REVIEW_SUPPRESS_FOCUS") == "1":
    instrument += '\n  window.addEventListener("focus", (event) => event.stopImmediatePropagation(), true);'
original_fetch = '    const answer = fetched(resource, options);'
fetch = '''    if (String(resource).endsWith("/rpc_send") && options?.body != null) {
      for (const line of new TextDecoder().decode(options.body).split("\\n")) {
        if (line.includes('"_tag":"Request"')) reviewerReads.push({ tag: JSON.parse(line).tag, time: performance.now() });
      }
    }
    const answer = fetched(resource, options);'''
marker = '        settled: document.getAnimations().length === 0,'
assert original_fetch in original and marker in original
patch.write_text(original.replace('  let drags = 0;', instrument).replace(original_fetch, fetch).replace(marker, '        reviewerReads, reviewerFocus,\n' + marker))
try:
    subprocess.run(["cargo", "build", "--locked", "-p", "ownmcp", "--features", "custom-protocol,webview-probe"], check=True)
finally:
    patch.write_text(original)

with tempfile.TemporaryDirectory(prefix="ownmcp-open-review-") as home:
    env = os.environ.copy()
    paths = dict(HOME=home, XDG_DATA_HOME=home + "/data", XDG_CONFIG_HOME=home + "/config", XDG_CACHE_HOME=home + "/cache", XDG_RUNTIME_DIR=home + "/runtime")
    for name, path in paths.items():
        pathlib.Path(path).mkdir(mode=0o700, exist_ok=True)
        env[name] = path
    env.update(OWNMCP_PROBE_MODE="driver", WEBKIT_DISABLE_DMABUF_RENDERER="1")
    wm = subprocess.Popen(["openbox"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    first = None
    try:
        deadline = time.monotonic() + 10
        while "window id" not in subprocess.check_output(["xprop", "-root", "_NET_SUPPORTING_WM_CHECK"], text=True):
            if time.monotonic() > deadline:
                raise TimeoutError("Openbox did not start")
            time.sleep(0.05)
        first = subprocess.Popen([binary, "--background"], env=env, stderr=subprocess.PIPE, stdin=subprocess.PIPE, text=True)
        log = queue.Queue()
        def collect():
            for line in first.stderr:
                log.put(line.strip())
        threading.Thread(target=collect, daemon=True).start()
        def wait_for(prefix, time_limit=12):
            limit = time.monotonic() + time_limit
            while time.monotonic() < limit:
                line = log.get(timeout=max(0.01, limit - time.monotonic()))
                if line.startswith(("shown ", "settled rpc ", "window ", "driver engine ", "driver state ", "admitted ", "retired ", "started")):
                    print(line, flush=True)
                if line.startswith(prefix):
                    return line.removeprefix(prefix)
            raise TimeoutError(prefix)
        def drive(command):
            first.stdin.write(command + "\n")
            first.stdin.flush()
        wait_for("shown /inbox", 30)
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            drive("engine")
            if json.loads(wait_for("driver engine "))["phase"] == "Running":
                break
            time.sleep(0.2)
        else:
            raise TimeoutError("The engine did not report Running")
        drive("state")
        assert json.loads(wait_for("driver state "))["visible"] is False
        subprocess.run([binary, "ownmcp://assistant/claude-desktop"], env=env, check=True, timeout=10)
        wait_for("shown /assistant/claude-desktop")
        drive("state")
        assert json.loads(wait_for("driver state "))["visible"] is True
        time.sleep(1)
        drive("header")
        stats = json.loads(wait_for("driver header "))
        print(json.dumps({"reads": stats["reviewerReads"], "focus": stats["reviewerFocus"]}), flush=True)
    finally:
        if first is not None:
            first.terminate()
            first.wait(timeout=5)
        wm.terminate()
        wm.wait(timeout=5)
