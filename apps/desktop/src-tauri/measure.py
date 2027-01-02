import base64, ctypes, io, json, os, statistics, subprocess, sys, tempfile, threading, time
from ctypes import wintypes
import mss, numpy as np
from PIL import Image
user = ctypes.windll.user32
user.SetProcessDPIAware()
shell = sys.argv[1]
def window_of(pid):
    found = []
    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def each(handle, _):
        owner = wintypes.DWORD()
        user.GetWindowThreadProcessId(handle, ctypes.byref(owner))
        title = ctypes.create_unicode_buffer(64)
        user.GetWindowTextW(handle, title, 64)
        if owner.value == pid and title.value == "OwnMCP" and user.IsWindowVisible(handle) and not user.IsIconic(handle): found.append(handle)
        return True
    user.EnumWindows(each, 0)
    return found[0] if found else None
def page_of(handle, shot):
    box = wintypes.RECT(); user.GetClientRect(handle, ctypes.byref(box))
    corner = wintypes.POINT(0, 0); user.ClientToScreen(handle, ctypes.byref(corner))
    x, y = max(corner.x, 0), max(corner.y, 0)
    return shot[y:max(corner.y + box.bottom, 0), x:max(corner.x + box.right, 0)]
def is_empty(page):
    if page.size == 0: return True
    flat = (page // 8).reshape(-1, 3).astype(np.int32)
    _, counts = np.unique(flat[:, 0] * 1024 + flat[:, 1] * 32 + flat[:, 2], return_counts=True)
    return counts.max() / counts.sum() > 0.995
class App:
    def __init__(self, variant):
        self.home = tempfile.mkdtemp(prefix="ownmcp-sight-")
        env = {**os.environ, "HOME": self.home, "XDG_DATA_HOME": self.home + "/data", "WEBVIEW2_USER_DATA_FOLDER": self.home + "/webview", "OWNMCP_PROBE_MODE": "driver", "OWNMCP_SIGHT": variant}
        self.lines = []
        self.began = time.perf_counter()
        self.child = subprocess.Popen([shell], env=env, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="replace")
        threading.Thread(target=lambda: [self.lines.append((time.perf_counter(), line.strip())) for line in self.child.stderr], daemon=True).start()
    def send(self, step): self.child.stdin.write(step + "\n"); self.child.stdin.flush()
    def sight(self):
        before = len(self.lines); self.send("sight"); until = time.perf_counter() + 5
        while time.perf_counter() < until:
            for _, line in self.lines[before:]:
                if line.startswith("driver sight "): return line[13:]
            time.sleep(0.02)
        return "no answer"
with mss.mss() as screen:
    def watch(app, since, within, after):
        seen, first, frames, whole = None, None, [], None
        while time.perf_counter() - since < within:
            at = time.perf_counter(); handle = window_of(app.child.pid)
            if handle is None: time.sleep(0.003); continue
            shot = np.asarray(screen.grab(screen.monitors[1]))[:, :, 2::-1]
            if window_of(app.child.pid) != handle: continue
            page = page_of(handle, shot)
            if seen is None: seen, first = at, page.copy()
            if whole is None and not is_empty(page): whole = at
            frames.append((at, page.copy()))
            if whole is not None and at - whole > after: break
        last = frames[-1][1] if frames else None
        same = next((at for at, page in frames if page.shape == last.shape and np.mean(np.any(np.abs(page.astype(int) - last.astype(int)) > 24, axis=2)) < 0.002), None)
        ms = lambda at: None if at is None else round((at - since) * 1000)
        return {"visible": ms(seen), "drawn": ms(whole), "settled": ms(same), "emptyFirst": None if first is None else bool(is_empty(first)), "frames": len(frames)}, first, last
    def picture(name, page):
        if page is None: return
        image = Image.fromarray(page).quantize(32); out = io.BytesIO(); image.save(out, "PNG", optimize=True)
        text = base64.b64encode(out.getvalue()).decode()
        for at in range(0, len(text), 4000): print("PICTURE", name, text[at:at + 4000])
    results = {}
    for round_ in range(int(sys.argv[2])):
        for variant in (("today", "page") if round_ % 2 == 0 else ("page", "today")):
            app = App(variant)
            first, shot, _ = watch(app, app.began, 120, 2)
            results.setdefault((variant, "start"), []).append(first)
            if round_ == 1: picture(f"{variant}-start", shot)
            time.sleep(1.5)
            for cycle, (leave, back) in enumerate([("hide", "focus")] * 4 + [("minimize", "restore")] * 4):
                app.send(leave); time.sleep(1.2); hidden = app.sight()
                since = time.perf_counter(); app.send(back)
                seen, shot, _ = watch(app, since, 10, 0.6)
                seen["hidden"], seen["back"] = hidden, app.sight()
                results.setdefault((variant, back), []).append(seen)
                if round_ == 1 and cycle in (1, 5): picture(f"{variant}-{back}", shot)
            app.child.kill(); app.child.wait(); time.sleep(0.5)
    for (variant, what), seen in sorted(results.items()):
        for key in ("visible", "drawn", "settled"):
            values = [one[key] for one in seen if one[key] is not None]
            print("RESULT", what, variant, key, "median", statistics.median(values) if values else None, "min", min(values, default=None), "max", max(values, default=None), "n", len(values), "of", len(seen))
        print("RESULT", what, variant, "empty first frames", sum(one["emptyFirst"] is True for one in seen), "of", len(seen), "frames", [one["frames"] for one in seen][:8])
        if what != "start": print("RESULT", what, variant, "told while away", sorted({one["hidden"] for one in seen}), "told back", sorted({one["back"] for one in seen}))
