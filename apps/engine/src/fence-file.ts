import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Clock, Duration, Effect, type Scope } from "effect";
import { lockError } from "./posix/ffi.ts";
import { flags, handleOf, win32 } from "./windows/ffi.ts";

export type Fence = { readonly _tag: "Taken" } | { readonly _tag: "Held" } | { readonly _tag: "Unknown"; readonly reason: string };

type Attempt = readonly [Fence, () => void];

const sharingViolation = 32;
const openAlways = 4;
const normalFile = 0x80;
const kept = () => {};

export const fenceIn = (data: string) => path.join(data, "engine.fence");

const takeNative = (file: string): Attempt => {
  const api = win32();
  const name = Buffer.from(`${file}\0`, "utf16le");
  const { handle, error } = handleOf(() => api.CreateFileW(name, flags.genericReadWrite, 0, null, openAlways, normalFile, 0n));
  if (error === undefined) return [{ _tag: "Taken" }, () => void api.CloseHandle(handle)];
  return [error === sharingViolation ? { _tag: "Held" } : { _tag: "Unknown", reason: `CreateFileW failed with error ${error}` }, kept];
};

const takePosix = (file: string): Attempt => {
  const descriptor = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
  const error = lockError(descriptor);
  if (error === undefined) return [{ _tag: "Taken" }, () => fs.closeSync(descriptor)];
  fs.closeSync(descriptor);
  return [error === os.constants.errno.EWOULDBLOCK || error === os.constants.errno.EAGAIN ? { _tag: "Held" } : { _tag: "Unknown", reason: `flock failed with errno ${error}` }, kept];
};

const attempt = (file: string): Attempt => {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    return (process.platform === "win32" ? takeNative : takePosix)(file);
  } catch (error) {
    return [{ _tag: "Unknown", reason: error instanceof Error ? error.message : String(error) }, kept];
  }
};

export const fileFence = (file: string, within: Duration.Duration = Duration.zero): Effect.Effect<Fence, never, Scope.Scope> =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(within);
    for (;;) {
      const [fence] = yield* Effect.acquireRelease(Effect.sync(() => attempt(file)), ([, release]) => Effect.sync(release));
      if (fence._tag !== "Held" || (yield* Clock.currentTimeMillis) >= deadline) return fence;
      yield* Effect.sleep(Duration.millis(100));
    }
  });

export const engineFence = (data: string, within?: Duration.Duration) => fileFence(fenceIn(data), within);
