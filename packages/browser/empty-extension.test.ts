import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Effect, Exit, Fiber, PubSub } from "effect";
import { TestClock } from "effect/testing";
import { startExtension } from "./empty-extension.ts";
import type { Event } from "./supervisor.ts";

const id = "ownmcpownmcpownmcpownmcpownmcpow";

const worker = (extension: string): Event => ({ method: "Target.targetCreated", params: { targetInfo: { type: "service_worker", url: `chrome-extension://${extension}/worker.js` } } });

const startedWith = (events: ReadonlyArray<Event>) =>
  Effect.gen(function* () {
    const directory = yield* Effect.acquireRelease(Effect.sync(() => mkdtempSync(path.join(tmpdir(), "empty-extension-"))), (made) => Effect.sync(() => rmSync(made, { recursive: true, force: true })));
    const published = yield* PubSub.unbounded<Event>();
    const start = yield* Effect.forkChild(startExtension({ call: (method) => Effect.succeed(method === "Extensions.loadUnpacked" ? { id } : {}), events: PubSub.subscribe(published) }, directory));
    yield* TestClock.adjust("4 seconds");
    for (const event of events) yield* PubSub.publish(published, event);
    yield* TestClock.adjust("900 millis");
    const early = start.pollUnsafe();
    yield* TestClock.adjust("200 millis");
    const end = yield* Fiber.await(start);
    return { early: early !== undefined, started: Exit.isSuccess(end) };
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise);

test("an extension has started once its own worker is in Chrome", async () => {
  expect(await startedWith([worker("another"), worker(id)])).toEqual({ early: true, started: true });
});

test("an extension whose worker is missing for 5 s fails, also beside the worker of another one", async () => {
  expect(await startedWith([worker("another")])).toEqual({ early: false, started: false });
});
