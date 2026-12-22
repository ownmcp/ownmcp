const out = (...args: ReadonlyArray<string>) => Bun.spawnSync([...args], { stdout: "pipe", stderr: "ignore" }).stdout.toString();

const list = (name: string) => (/window id # (.*)/.exec(out("xprop", "-root", name))?.[1] ?? "").match(/0x[0-9a-f]+/g) ?? [];

const pidOf = (window: string) => Number(/= (\d+)/.exec(out("xprop", "-id", window, "_NET_WM_PID"))?.[1] ?? 0);

const own = (pid: number) => list("_NET_CLIENT_LIST(WINDOW)").concat(list("_NET_CLIENT_LIST")).filter((window) => pidOf(window) === pid);

export const look = (pid: number) => {
  const [window = ""] = own(pid);
  const stack = list("_NET_CLIENT_LIST_STACKING");
  const [active = ""] = list("_NET_ACTIVE_WINDOW");
  return { windows: new Set(own(pid)).size, minimized: out("xprop", "-id", window, "WM_STATE").includes("Iconic"), front: stack.at(-1) === window, active: active === window, attention: out("xprop", "-id", window, "_NET_WM_STATE").includes("DEMANDS_ATTENTION") };
};

export const minimize = (pid: number) => void out("xdotool", "windowminimize", own(pid)[0] ?? "");

export const cover = () => {
  const child = Bun.spawn(["xterm", "-geometry", "200x70+0+0"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  Bun.sleepSync(1_500);
  const window = list("_NET_CLIENT_LIST").find((candidate) => pidOf(candidate) === child.pid);
  if (window !== undefined) out("xdotool", "windowactivate", "--sync", window);
  return () => child.kill("SIGKILL");
};
