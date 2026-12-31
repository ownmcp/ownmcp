import { homedir } from "node:os";
import path from "node:path";
import { Console, Context, Duration, Effect, Layer, type Scope } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { DesktopAppNotRunning } from "./errors.ts";
import { withDumpsAsAtStart } from "./linux/memory-dumps.ts";
import { type System, system } from "./system.ts";

const shells: { readonly [S in System]: string } = { darwin: "ownmcp-desktop", linux: "ownmcp-desktop", win32: "ownmcp-desktop.exe" };

export const desktopApp = (engine: string) => path.join(path.dirname(engine), shells[system]);

export class DesktopApp extends Context.Service<DesktopApp, { readonly start: (window: Duration.Duration) => Effect.Effect<void, DesktopAppNotRunning, Scope.Scope> }>()("ownmcp/engine/DesktopApp") {
  static readonly layer = Layer.effect(this)(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const shell = desktopApp(process.execPath);
      const args = ["--background", "--by-assistant", ...(system === "win32" ? ["--through-explorer"] : [])];
      const started: Effect.Effect<unknown, unknown, Scope.Scope> =
        system === "win32"
          ? Effect.tryPromise(async () => (await import("@ownmcp.dev/browser/windows")).startWithoutHandles(shell, args, homedir()))
          : Effect.flatMap(withDumpsAsAtStart(spawner.spawn(ChildProcess.make(shell, args, { cwd: homedir(), detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" }))), (handle) => handle.unref);
      return {
        start: (window) =>
          Console.error(`Starting OwnMCP. Takes up to ${Duration.toSeconds(window)} seconds.`).pipe(
            Effect.andThen(started),
            Effect.mapError(() => new DesktopAppNotRunning()),
            Effect.asVoid,
          ),
      };
    }),
  );
}
