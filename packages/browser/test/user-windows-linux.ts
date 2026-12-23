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

export const closeWindowsOf = (pid: number) => {
  for (const { window, owner } of owned()) if (owner === pid) Bun.spawnSync(["xdotool", "windowactivate", "--sync", window, "key", "ctrl+w"], { stdout: "ignore", stderr: "inherit" });
};
