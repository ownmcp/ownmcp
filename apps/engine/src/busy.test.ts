import { afterEach, describe, expect, test } from "bun:test";
import { RunningWrites } from "@ownmcp.dev/actions/registry";
import { type Duration, Effect, Layer, SubscriptionRef } from "effect";
import { TestClock } from "effect/testing";
import { connectedAs, connectEngineAt, scriptedBrowser } from "../test/connect-engine.ts";
import { scratch, until } from "../test/harness.ts";
import { fileCredentials } from "../test/mirror-start.ts";
import { actionOver, callAction, childEnvironment, integration, mcpAt, stdioChild } from "../test/platform-engine.ts";
import { gate } from "../test/registered-accounts.ts";
import { absentShell, entryOf, standInRegistry } from "../test/stand-in-registry.ts";
import { closeRoutes, onEnd } from "../test/tailscale-route/harness.ts";
import { moving } from "../test/tailscale-route/issuer.ts";
import { conversation, heldSite, servedAt } from "../test/tailscale-route/served.ts";
import { layerBusy, layerOccupied, Occupied } from "./busy.ts";
import { ShellControl } from "./supervised.ts";
import { codeLifetime } from "./tailscale-route/issuer/codes.ts";

afterEach(closeRoutes);

const told = () => {
  const { shell, busy, publish } = standInRegistry(scratch("busy-shell"));
  publish([entryOf("1.0.0")]);
  const becomes = (value: boolean) => until(async () => busy.at(-1) === value, 10_000, `The message that busy is ${value}`);
  const stays = async (value: boolean) => {
    await Bun.sleep(300);
    expect(busy.at(-1)).toBe(value);
  };
  return { shell, busy, becomes, stays };
};

const servedFor = async () => {
  const [app, site] = [told(), heldSite()];
  const engine = await servedAt({ shell: app.shell, executor: site.executor, time: moving(codeLifetime) });
  await app.becomes(false);
  const signedIn = async () => {
    await engine.switchOn();
    const { access } = await engine.signedIn();
    await app.stays(true);
    await engine.time.later(codeLifetime);
    await app.becomes(false);
    return access;
  };
  return { app, site, engine, signedIn };
};

const enrolling = async (home?: string, removing: Effect.Effect<void> = Effect.void) => {
  const [app, root] = [told(), scratch("busy-connect")];
  const browser = scriptedBrowser(root);
  const engine = await connectEngineAt(root, browser, { shell: app.shell, fixture: { credentials: fileCredentials(root, removing) }, ...(home === undefined ? {} : { home }) });
  onEnd(async () => void (await engine.stop()));
  await app.becomes(false);
  return { app, root, browser, engine };
};

describe("the desktop app learns that OwnMCP is busy", () => {
  test("from the start of an owner's call to its end", async () => {
    const { app, site, engine } = await servedFor();
    const reading = actionOver(engine.target, "tool call", { tool: "get_conversation", account: "a", input: { id: "c-1" } });
    await site.reach(1, 0);
    await app.stays(true);
    site.read.open();
    await reading;
    await app.becomes(false);
  });

  test("from the first call of an assistant on another device to the end of the last one, while its open stream alone holds nothing back", async () => {
    const { app, site, engine, signedIn } = await servedFor();
    const access = await signedIn();
    await engine.listening(access);
    await app.stays(false);
    const reading = await engine.calling(access, "get_conversation", conversation);
    const writing = await engine.calling(access, "send_message", { account: "a", conversation: "c-1", text: "hi", intentId: "i-1" });
    await site.reach(1, 1);
    await app.stays(true);
    site.read.open();
    await reading.until(({ text }) => text.includes('"id":1'));
    await app.stays(true);
    site.write.open();
    await writing.until(({ text }) => text.includes('"id":1'));
    await app.becomes(false);
    await app.stays(false);
  });

  test("until an assistant on another device drops the connection of its last call", async () => {
    const { app, site, engine, signedIn } = await servedFor();
    const access = await signedIn();
    const reading = await engine.calling(access, "get_conversation", conversation);
    await site.reach(1, 0);
    await app.stays(true);
    reading.socket.destroy();
    await app.becomes(false);
  });

  test("until the end of a write whose assistant on another device is gone", async () => {
    const { app, site, engine, signedIn } = await servedFor();
    const access = await signedIn();
    const writing = await engine.calling(access, "send_message", { account: "a", conversation: "c-1", text: "hi", intentId: "i-1" });
    await site.reach(0, 1);
    await app.stays(true);
    writing.socket.destroy();
    await Bun.sleep(1_000);
    await app.stays(true);
    site.write.open();
    await app.becomes(false);
  });

  test("while an assistant on this device is connected, also without a call, until its connection is cut", async () => {
    const { app, engine } = await servedFor();
    const [first, second] = [await mcpAt(engine.target, "default"), await mcpAt(engine.target, "default")];
    await first.listed();
    await app.becomes(true);
    first.listen();
    first.close();
    await app.stays(true);
    second.close();
    await app.becomes(false);
  });

  test("until the process of an assistant on this device is killed", async () => {
    const home = scratch("busy-home");
    const { app, root } = await enrolling(home);
    const client = await stdioChild(childEnvironment(home), root, "default");
    onEnd(() => client.close().catch(() => undefined));
    await client.listTools();
    await app.becomes(true);
    await app.stays(true);
    const { transport } = client;
    if (transport === undefined || !("pid" in transport) || typeof transport.pid !== "number") throw new Error("The assistant has no process.");
    process.kill(transport.pid, "SIGKILL");
    await app.becomes(false);
  });

  test("from the start of a sign-in to its end, also after the window that asked for it is gone", async () => {
    const { app, engine } = await enrolling();
    const attempt = await engine.start({ integration });
    await engine.waits(attempt);
    await app.stays(true);
    await engine.cancel(attempt);
    await engine.ends(attempt);
    await app.becomes(false);
  });

  test("while the code of an assistant's sign-in can still be redeemed", async () => {
    const { app, engine } = await servedFor();
    await engine.switchOn();
    const id = await engine.register();
    await app.stays(false);
    const code = await engine.authorize(id);
    await app.stays(true);
    expect((await engine.exchange(id, code)).status).toBe(200);
    await engine.time.later(codeLifetime - 1);
    await app.stays(true);
    await engine.time.later(1);
    await app.becomes(false);
  });

  test("while the data of an account is being deleted", async () => {
    let held: ReturnType<typeof gate> | undefined;
    const { app, browser, engine } = await enrolling(undefined, Effect.suspend(() => held?.wait ?? Effect.void));
    const account = await connectedAs(engine, browser, "ann");
    await callAction(engine.target, "account disconnect", { account });
    await app.becomes(false);
    held = gate();
    const deleting = callAction(engine.target, "account delete-data", { account, classes: ["mirror", "browser"] });
    await held.reached;
    await app.stays(true);
    held.open();
    await deleting;
    await app.becomes(false);
  });

  test("never by the list of accounts that an open window reads", async () => {
    const { app, engine } = await enrolling();
    for (let read = 0; read < 5; read += 1) await engine.list();
    await app.stays(false);
    expect(app.busy).toEqual([false]);
  });
});

const settle = Effect.promise(async () => {
  for (let step = 0; step < 20; step += 1) await new Promise<void>((resolve) => setImmediate(resolve));
});

const pass = (time: Duration.Input) => Effect.andThen(settle, Effect.andThen(TestClock.adjust(time), settle));

type At = { readonly answers: (value: boolean) => void; readonly holds: (reply: Effect.Effect<void>) => void; readonly occupied: Occupied; readonly writes: SubscriptionRef.SubscriptionRef<number> };

const sentIn = (steps: (at: At) => Effect.Effect<unknown>, { present = true, firstReply = Effect.void }: { readonly present?: boolean; readonly firstReply?: Effect.Effect<void> } = {}) =>
  Effect.gen(function* () {
    const taken: Array<boolean> = [];
    let answers = true;
    let reply = firstReply;
    const writes = yield* SubscriptionRef.make(0);
    const shell: ShellControl = { ...absentShell, present, busy: (busy) => Effect.suspend(() => (answers ? Effect.andThen(Effect.sync(() => void taken.push(busy)), reply) : Effect.fail({ _tag: "OutcomeUnknown" } as const))) };
    const services = Layer.mergeAll(layerOccupied, Layer.succeed(ShellControl)(shell), Layer.succeed(RunningWrites)(writes));
    const occupied = yield* Effect.provideContext(Occupied, yield* Layer.build(Layer.provideMerge(layerBusy, services)));
    yield* settle;
    yield* steps({ answers: (value) => void (answers = value), holds: (next) => void (reply = next), occupied, writes });
    yield* settle;
    return taken;
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise);

describe("the message to the desktop app", () => {
  test("goes out once per change, also when a write takes over from a call", async () => {
    const seen = await sentIn(({ occupied, writes }) =>
      Effect.gen(function* () {
        yield* occupied.during(Effect.andThen(settle, Effect.andThen(SubscriptionRef.set(writes, 1), settle)));
        yield* Effect.andThen(settle, SubscriptionRef.set(writes, 0));
      }),
    );
    expect(seen).toEqual([false, true, false]);
  });

  test("goes out again after a second until the desktop app takes it", async () => {
    const seen = await sentIn(({ answers, occupied }) =>
      occupied.during(
        Effect.gen(function* () {
          answers(false);
          yield* pass("3 seconds");
          answers(true);
          yield* pass("1 second");
          yield* pass("1 minute");
        }),
      ),
    );
    expect(seen).toEqual([false, true, false]);
  });

  test("carries the state of its own time when an earlier one failed", async () => {
    const seen = await sentIn(({ answers, occupied }) =>
      Effect.gen(function* () {
        answers(false);
        yield* occupied.during(pass("3 seconds"));
        answers(true);
        yield* pass("1 second");
      }),
    );
    expect(seen).toEqual([false, false]);
  });

  test.each([["fails", Effect.fail("refused")], ["breaks", Effect.die("broken")], ["is cut", Effect.interrupt]])("goes out at the end of a call that %s", async (_, end) => {
    expect(await sentIn(({ occupied }) => Effect.exit(occupied.during(Effect.andThen(settle, end))))).toEqual([false, true, false]);
  });

  test("goes out again as false after a call that began and ended while an earlier message waited", async () => {
    const first = gate();
    const seen = await sentIn(({ holds, occupied }) => Effect.andThen(occupied.during(settle), Effect.andThen(Effect.sync(() => (holds(Effect.void), first.open())), settle)), { firstReply: first.wait });
    expect(seen).toEqual([false, false]);
  });

  test.each([["was slow", false], ["was lost", true]])("is true at the end when a write begins while a message waits, after two calls whose first message %s", async (_, lost) => {
    const [first, second, one, other] = [gate(), gate(), gate(), gate()];
    const seen = await sentIn(
      ({ answers, holds, occupied, writes }) =>
        Effect.gen(function* () {
          answers(!lost);
          for (const call of [one, other]) yield* Effect.andThen(Effect.forkChild(occupied.during(call.wait)), settle);
          for (const call of [one, other]) yield* Effect.andThen(Effect.sync(call.open), settle);
          answers(true);
          holds(second.wait);
          first.open();
          yield* pass("1 second");
          yield* Effect.andThen(SubscriptionRef.set(writes, 1), settle);
          holds(Effect.void);
          second.open();
          yield* pass("1 second");
        }),
      { firstReply: lost ? Effect.void : first.wait },
    );
    expect(seen.at(-1)).toBe(true);
  });

  test("goes out for none of it without the desktop app", async () => {
    expect(await sentIn(({ occupied }) => occupied.during(settle), { present: false })).toEqual([]);
  });
});
