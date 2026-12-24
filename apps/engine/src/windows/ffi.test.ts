import { afterEach, describe, expect, test } from "bun:test";
import { dlopen, FFIType } from "bun:ffi";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect, Result } from "effect";
import { pipeOf } from "../endpoint.ts";
import { engineFence } from "../fence-file.ts";
import type { Duplex } from "../session.ts";
import { connect } from "../transport.ts";
import { errors, handleType, invalidHandle, win32 } from "./ffi.ts";
import { currentUserSid, listenPipe } from "./pipe.ts";

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const sharingViolation = 32;

const losing = (code: number, times: number) => {
  const { GetLastError } = win32();
  let lost = 0;
  const losingRead = () => {
    const kept = GetLastError();
    if (kept !== code || lost === times) return kept;
    lost += 1;
    return errors.lost;
  };
  Object.assign(win32(), { GetLastError: losingRead });
  cleanups.push(() => Object.assign(win32(), { GetLastError }));
  return () => lost;
};

const testPipe = () => pipeOf(`ownmcp-test-${crypto.randomUUID()}`, currentUserSid());

const listening = async (endpoint: ReturnType<typeof testPipe>) => {
  const accepted = Promise.withResolvers<Duplex>();
  const listener = await Effect.runPromise(listenPipe(endpoint, accepted.resolve, accepted.reject));
  cleanups.push(listener.close);
  return accepted.promise;
};

const failureOf = async (attempt: Effect.Effect<unknown, { readonly message: string }>) => Result.match(await Effect.runPromise(Effect.result(attempt)), { onSuccess: () => undefined, onFailure: ({ message }) => message });

describe.skipIf(process.platform !== "win32")("an error code that Windows loses once", () => {
  test("leaves a missing engine absent", async () => {
    const lost = losing(errors.fileNotFound, 1);
    expect({ found: await Effect.runPromise(connect(testPipe())), lost: lost() }).toEqual({ found: "absent", lost: 1 });
  });

  test("leaves a second engine refused because the first one answers", async () => {
    const endpoint = testPipe();
    void listening(endpoint);
    const lost = losing(errors.accessDenied, 1);
    expect({ refusal: await failureOf(listenPipe(endpoint, () => {}, () => {})), lost: lost() }).toEqual({ refusal: `EngineAlreadyRunning: An engine answers on ${endpoint.path}.`, lost: 1 });
  });

  test("leaves a held start lock held", async () => {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), "ownmcp-fence-"));
    cleanups.push(() => fs.rmSync(data, { recursive: true, force: true }));
    const second = Effect.scoped(
      Effect.gen(function* () {
        yield* engineFence(data);
        const lost = losing(sharingViolation, 1);
        return { fence: (yield* engineFence(data))._tag, lost: lost() };
      }),
    );
    expect(await Effect.runPromise(second)).toEqual({ fence: "Held", lost: 1 });
  });

  test("leaves a waiting connection open for the next message", async () => {
    const endpoint = testPipe();
    const accepted = listening(endpoint);
    const client = await Effect.runPromise(connect(endpoint));
    if (client === "absent") throw new Error("The pipe is absent.");
    cleanups.push(client.destroy);
    const read = client.readable.getReader().read();
    const lost = losing(errors.ioIncomplete, 5);
    while (lost() < 5) await Bun.sleep(5);
    await (await accepted).write(Buffer.from("next"));
    const { value } = await read;
    expect(value === undefined ? "closed" : Buffer.from(value).toString()).toBe("next");
  });
});

describe.skipIf(process.platform !== "win32")("a call of Windows that gives a handle", () => {
  test("fails with its code 0 when every attempt loses the code", async () => {
    const endpoint = testPipe();
    losing(errors.fileNotFound, Number.POSITIVE_INFINITY);
    expect(await failureOf(connect(endpoint))).toEndWith("CreateFileW failed with error 0");
  });

  test("tells the invalid handle from the largest ones that Windows can give", () => {
    const { DecodePointer } = dlopen("kernel32.dll", { DecodePointer: { args: [FFIType.u64], returns: handleType } }).symbols;
    const { EncodePointer } = dlopen("kernel32.dll", { EncodePointer: { args: [FFIType.u64], returns: FFIType.u64 } }).symbols;
    const returned = [0xffff_ffff_ffff_ffffn, 0x7fff_fffcn, 0xffff_ffff_ffff_fffcn].map((value) => DecodePointer(EncodePointer(value)));
    expect(returned).toEqual([invalidHandle, 0x7fff_fffc, -4]);
  });
});
