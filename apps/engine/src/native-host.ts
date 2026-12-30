import { existsSync } from "node:fs";
import { companionPreface, ExtensionOrigin } from "@ownmcp.dev/protocol/interface";
import { Effect, Schema } from "effect";
import { endpoint } from "./endpoint.ts";
import { EndpointAbsent } from "./errors.ts";
import { stdout, type Write } from "./stdout.ts";
import { dial, Transport } from "./transport.ts";

const redialEvery = 5_000;

const heldBeforeLink = 64 * 1024;

const heldWhileLinked = 64 * 1024 * 1024;

const stallLimit = 2_000;

const flushLimit = 1_000;

const piece = 64 * 1024;

const isExtensionOrigin = Schema.is(ExtensionOrigin);

const isAbsent = Schema.is(EndpointAbsent);

const within = (promise: Promise<unknown>, limit: number) => Promise.race([promise.then(() => true), Bun.sleep(limit).then(() => false)]);

const signal = () => {
  let next = Promise.withResolvers<void>();
  return {
    raised: () => next.promise,
    raise: () => {
      next.resolve();
      next = Promise.withResolvers<void>();
    },
  };
};

const inputOf = (source: AsyncIterable<Uint8Array>) => {
  const held: Uint8Array[] = [];
  const filled = signal();
  const taken = signal();
  let size = 0;
  let linked = false;
  let ended = false;

  const read = async () => {
    for await (const chunk of source) {
      held.push(chunk);
      size += chunk.length;
      filled.raise();
      if (!linked && size > heldBeforeLink) return "overflowed";
      while (size >= heldWhileLinked) if (!(await within(taken.raised(), stallLimit))) return "stalled";
    }
    return "ended";
  };

  return {
    read: () =>
      read()
        .catch(() => "ended" as const)
        .finally(() => {
          ended = true;
          filled.raise();
        }),
    forward: async (to: Write) => {
      linked = true;
      for (;;) {
        const chunk = held.shift();
        if (chunk === undefined) {
          if (ended) return;
          await filled.raised();
          continue;
        }
        for (let offset = 0; offset < chunk.length; offset += piece) {
          const part = chunk.subarray(offset, offset + piece);
          await to(part);
          size -= part.length;
          taken.raise();
        }
      }
    },
  };
};

const notices = {
  noExtension: "The first argument names no browser extension, so nothing connects.",
  overflowed: "The extension sent more than the program holds while OwnMCP is closed.",
  stalled: "OwnMCP stopped taking what the extension sends.",
  programGone: "The program file is gone.",
};

const linked = (program: string) =>
  Effect.gen(function* () {
    const reported = new Set<string>();
    while (existsSync(program)) {
      const dialled = yield* Effect.result(Effect.flatMap(endpoint, dial));
      if (dialled._tag === "Success") return dialled.success;
      const { failure } = dialled;
      if (!isAbsent(failure) && !reported.has(failure._tag)) {
        reported.add(failure._tag);
        console.error(`OwnMCP is out of reach: ${failure._tag}.`);
      }
      yield* Effect.sleep(redialEvery);
    }
    return "programGone" as const;
  });

const host = async (origin: string, source: AsyncIterable<Uint8Array>, write: Write, program: string): Promise<keyof typeof notices | "ended"> => {
  const input = inputOf(source);
  const reading = input.read();
  const duplex = await Promise.race([reading, Effect.runPromise(Effect.provide(linked(program), Transport.layer))]);
  if (typeof duplex === "string") return duplex;
  const forwarded = duplex
    .write(companionPreface(origin))
    .then(() => input.forward(duplex.write))
    .catch(() => undefined);
  const answered = (async () => {
    for await (const chunk of duplex.readable) await write(chunk);
    return "ended" as const;
  })().catch(() => "ended" as const);
  const end = await Promise.race([reading.then((how) => (how === "ended" ? within(forwarded, flushLimit).then(() => how) : how)), answered]);
  duplex.destroy();
  return end;
};

const unstopped = new AbortController().signal;

export const runNativeHost = async ([origin]: readonly string[]) => {
  const write = stdout();
  const end = isExtensionOrigin(origin) ? await host(origin, process.stdin, (bytes) => write(bytes, unstopped), process.execPath) : "noExtension";
  if (end !== "ended") console.error(notices[end]);
  process.exit(end === "ended" || end === "programGone" ? 0 : 1);
};
