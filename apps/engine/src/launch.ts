import path from "node:path";
import { Context, Effect, Layer, type Scope } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { DesktopAppNotRunning } from "./errors.ts";
import { type System, system } from "./system.ts";

const shells: { readonly [S in System]: (engine: string) => string } = {
  darwin: (engine) => path.join(path.dirname(engine), "ownmcp"),
  linux: (engine) => path.join(path.dirname(engine), "ownmcp"),
  win32: (engine) => path.join(path.dirname(engine), "ownmcp.exe"),
};

export const desktopApp = (engine: string) => shells[system](engine);

export class DesktopApp extends Context.Service<DesktopApp, { readonly start: Effect.Effect<void, DesktopAppNotRunning, Scope.Scope> }>()("ownmcp/engine/DesktopApp") {
  static readonly layer = Layer.effect(this)(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const shell = desktopApp(process.execPath);
      const command = ChildProcess.make(shell, ["--background"], { detached: true, windowsHide: false, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      return {
        start: Effect.logInfo("starting the desktop app").pipe(
          Effect.andThen(spawner.spawn(command)),
          Effect.flatMap((handle) => handle.unref),
          Effect.mapError(() => new DesktopAppNotRunning()),
          Effect.asVoid,
        ),
      };
    }),
  );
}
