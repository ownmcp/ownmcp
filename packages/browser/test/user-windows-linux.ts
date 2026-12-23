import { readFileSync } from "node:fs";

const output = (...command: Array<string>) => Bun.spawnSync(command, { stdout: "pipe", stderr: "ignore" }).stdout.toString();

const property = (...args: ReadonlyArray<string>) => output("xprop", ...args);

export const parentOf = (pid: number) => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
  } catch {
    return undefined;
  }
};

const owned = () => {
  const managed = /window id #(.*)/.exec(property("-root", "_NET_CLIENT_LIST"))?.[1];
  if (managed === undefined) throw new Error("No window manager lists the windows of the user display.");
  return (managed.match(/0x[0-9a-f]+/g) ?? []).flatMap((window) => {
    const owner = /= (\d+)/.exec(property("-id", window, "_NET_WM_PID"))?.[1];
    return owner === undefined ? [] : [{ window, owner: Number(owner) }];
  });
};

const detailsOf = (window: string) => {
  const info = output("xwininfo", "-id", window);
  const side = (name: string) => {
    const value = new RegExp(`${name}: (\\d+)`).exec(info)?.[1];
    return value === undefined ? undefined : Number(value);
  };
  return { title: / = "(.*)"/.exec(property("-id", window, "_NET_WM_NAME"))?.[1], width: side("Width"), height: side("Height") };
};

export const shownWindows = () => owned().map(({ window, owner }) => ({ number: Number(window), owner, details: () => detailsOf(window) }));

export const closeWindowsOf = async (pid: number) => {
  let pressed = false;
  for (const deadline = Date.now() + 15_000; Date.now() < deadline; await Bun.sleep(250)) {
    const windows = owned().filter(({ owner }) => owner === pid);
    if (pressed && windows.length === 0) return;
    for (const { window } of windows) Bun.spawnSync(["xdotool", "windowactivate", "--sync", window, "key", "ctrl+w"], { stdout: "ignore", stderr: "inherit", timeout: 5_000 });
    pressed ||= windows.length > 0;
  }
  throw new Error(`The process ${pid} ${pressed ? "still shows a window" : "showed no window"} after 15 s of Ctrl+W.`);
};
