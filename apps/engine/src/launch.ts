import { homedir } from "node:os";
import path from "node:path";
import { Console, Context, Effect, Layer, type Scope } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { DesktopAppNotRunning } from "./errors.ts";
import { type System, system } from "./system.ts";

const shells: { readonly [S in System]: string } = { darwin: "ownmcp-desktop", linux: "ownmcp-desktop", win32: "ownmcp-desktop.exe" };

export const desktopApp = (engine: string) => path.join(path.dirname(engine), shells[system]);

export class DesktopApp extends Context.Service<DesktopApp, { readonly start: Effect.Effect<void, DesktopAppNotRunning, Scope.Scope> }>()("ownmcp/engine/DesktopApp") {
  static readonly layer = Layer.effect(this)(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const shell = desktopApp(process.execPath);
      const command = ChildProcess.make(shell, ["--background"], { cwd: homedir(), detached: true, windowsHide: false, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      return {
        start: Console.error("Starting OwnMCP. Takes up to 10 seconds.").pipe(
          Effect.andThen(spawner.spawn(command)),
          Effect.flatMap((handle) => handle.unref),
          Effect.mapError(() => new DesktopAppNotRunning()),
          Effect.asVoid,
        ),
      };
    }),
  );
}
