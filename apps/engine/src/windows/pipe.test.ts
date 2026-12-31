import { afterEach, describe, expect, test } from "bun:test";
import { Effect, Logger } from "effect";
import { pipeOf } from "../endpoint.ts";
import { connect } from "../transport.ts";
import { win32 } from "./ffi.ts";
import { currentUserSid, listenPipe, stdoutPipe } from "./pipe.ts";

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

describe.skipIf(process.platform !== "win32")("the engine pipe", () => {
  test("reports a connection that cannot be admitted, and takes the next one", async () => {
    const endpoint = pipeOf(`ownmcp-test-${crypto.randomUUID()}`, currentUserSid());
    const refused = new Error("not admitted");
    const errors: Error[] = [];
    const admitted = Promise.withResolvers<void>();
    let connections = 0;
    const listener = await Effect.runPromise(
      listenPipe(
        endpoint,
        (duplex) => {
          connections += 1;
          if (connections === 1) throw refused;
          cleanups.push(duplex.destroy);
          admitted.resolve();
        },
        (error) => void errors.push(error),
      ),
    );
    cleanups.push(listener.close);
    for (let call = 0; call < 2; call += 1) {
      const duplex = await Effect.runPromise(connect(endpoint));
      if (duplex === "absent") throw new Error("The pipe is absent.");
      cleanups.push(duplex.destroy);
    }
    await admitted.promise;
    expect(errors).toEqual([refused]);
  });

  test("takes a connection after user32.dll did not load, and logs that once", async () => {
    const endpoint = pipeOf(`ownmcp-test-${crypto.randomUUID()}`, currentUserSid());
    const api = win32();
    const { LoadLibraryW } = api;
    Object.assign(api, { LoadLibraryW: () => 0n });
    cleanups.push(() => Object.assign(api, { LoadLibraryW }));
    const logs: string[] = [];
    const admitted = Promise.withResolvers<void>();
    const listener = await Effect.runPromise(
      listenPipe(
        endpoint,
        (duplex) => {
          cleanups.push(duplex.destroy);
          admitted.resolve();
        },
        admitted.reject,
      ).pipe(Effect.provide(Logger.layer([Logger.make(({ message }) => void logs.push(String(message)))]))),
    );
    cleanups.push(listener.close);
    const duplex = await Effect.runPromise(connect(endpoint));
    if (duplex === "absent") throw new Error("The pipe is absent.");
    cleanups.push(duplex.destroy);
    await admitted.promise;
    expect(logs).toEqual([expect.stringMatching(/^user32\.dll not loaded: LoadLibraryW failed with error \d+$/)]);
  });
});

describe.skipIf(process.platform !== "win32")("the output pipe of the stdio shim", () => {
  test("starts no native write after a stop, also inside a piece that the client has not taken", async () => {
    const api = win32();
    const { SetNamedPipeHandleState, WriteFile } = api;
    cleanups.push(() => Object.assign(api, { SetNamedPipeHandleState, WriteFile }));
    const stop = new AbortController();
    let writes = 0;
    Object.assign(api, {
      SetNamedPipeHandleState: () => 1,
      WriteFile: () => {
        writes += 1;
        if (writes === 3) stop.abort(new Error("stopped"));
        return 1;
      },
    });
    const write = stdoutPipe();
    if (write === undefined) throw new Error("The output is no pipe.");
    const outcome = await Promise.race([write(new Uint8Array(4_096), stop.signal).then(() => "written", (error: Error) => error.message), Bun.sleep(5_000).then(() => "goes on")]);
    expect({ outcome, writes }).toEqual({ outcome: "stopped", writes: 3 });
  });
});
