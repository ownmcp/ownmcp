import { spawn } from "node:child_process";
import path from "node:path";
import { Effect } from "effect";
import { type System, system } from "./system.ts";

const shells: { readonly [S in System]: (engine: string) => string } = {
  darwin: (engine) => path.join(path.dirname(engine), "ownmcp"),
  linux: (engine) => path.join(path.dirname(engine), "ownmcp"),
  win32: (engine) => path.join(path.dirname(engine), "ownmcp.exe"),
};

export const desktopApp = (engine: string) => shells[system](engine);

export const startDesktopApp = Effect.callback<boolean>((resume) => {
  const child = spawn(desktopApp(process.execPath), [], { detached: true, stdio: "ignore", windowsHide: false });
  child.once("error", () => resume(Effect.succeed(false)));
  child.once("spawn", () => {
    child.unref();
    resume(Effect.succeed(true));
  });
});
