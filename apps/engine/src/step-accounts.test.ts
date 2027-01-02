import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { IntegrationList } from "@ownmcp.dev/contracts/grant";
import { Duration, Effect, Option, Result, Schema } from "effect";
import { TestClock } from "effect/testing";
import { type ConnectEngine, connectEngineAt, scriptedBrowser } from "../test/connect-engine.ts";
import { scratch } from "../test/harness.ts";
import { callAction, grantOver } from "../test/platform-engine.ts";
import { assistantAt, closeAll, until as reached } from "../test/registered-accounts.ts";
import { began, codeStep, guestWith, pageStep, pinStep, scriptedBridge, settled, stepOf, type StepsWorld, until, withBridges, wordOf } from "../test/scripted-steps.ts";
import type { Guest } from "./connect.ts";

const engines: Array<ConnectEngine> = [];

afterEach(async () => {
  await closeAll();
  for (const engine of engines.splice(0).reverse()) await engine.stop();
});

const proven = (subject = "ann") => ({ _tag: "Proven" as const, identity: { authority: "relay.example", subject } });

const [north, south] = ["https://north.example", "https://south.example/moodle"] as const;

const orders = ["repair first", "add first"] as const;

describe("the sign-ins of one bridge", () => {
  test("at two sites stand beside each other, and a second start at a site joins the one there", () => {
    const bridge = scriptedBridge();
    return withBridges("accounts-sites", { relay: bridge }, ({ begins, start, connects }) =>
      Effect.gen(function* () {
        const first = yield* begins(bridge, { integration: "relay", site: north });
        const second = yield* begins(bridge, { integration: "relay", site: south });
        const third = yield* start({ integration: "relay", site: north });
        const running = yield* connects.running;
        expect({ apart: first.attempt !== second.attempt, joined: third === first.attempt, sites: [first.run.site, second.run.site], running: running.map(({ site }) => site) }).toEqual({ apart: true, joined: true, sites: [north, south], running: [north, south] });
      }),
    );
  });

  test("at a site that asks to wait are held back there, and open at another site", () => {
    const bridge = scriptedBridge();
    return withBridges("accounts-site-limit", { relay: bridge }, ({ begins, connects, word }) =>
      Effect.gen(function* () {
        const { attempt, run } = yield* begins(bridge, { integration: "relay", site: north });
        run.ends({ _tag: "Unproven", reason: "RateLimited", retryAfter: Duration.seconds(90) });
        yield* word(attempt, "Cooldown");
        const held = yield* Effect.flip(connects.start({ integration: "relay", site: north }));
        const other = yield* begins(bridge, { integration: "relay", site: south });
        expect({ held: held._tag, runs: bridge.runs.map(({ site }) => site), other: other.run.site }).toEqual({ held: "Cooldown", runs: [north, south], other: south });
      }),
    );
  });

  test.each(orders)("leave the repair of an account alone when a new one is added at another site, %s", (order) => {
    const bridge = scriptedBridge();
    return withBridges("accounts-repair-site", { relay: bridge }, ({ begins, connected, disconnect, step }) =>
      Effect.gen(function* () {
        const account = yield* connected(bridge, { integration: "relay" }, "ann");
        yield* disconnect(account);
        const targets = [{ account }, { integration: "relay", site: south }] as const;
        const attempts: Array<string> = [];
        for (const target of order === "repair first" ? targets : targets.toReversed()) {
          const { attempt, run } = yield* begins(bridge, target);
          run.offers(codeStep("c-1"));
          yield* step(attempt);
          attempts.push(attempt);
        }
        expect(new Set(attempts).size).toBe(2);
      }),
    );
  });

  test.each(orders)("for an account without a connection and for a new one are one sign-in where a site has one account, %s", (order) => {
    const bridge = scriptedBridge();
    return withBridges("accounts-one", { relay: bridge }, ({ begins, start, connected, disconnect }) =>
      Effect.gen(function* () {
        const account = yield* connected(bridge, { integration: "relay" }, "ann");
        yield* disconnect(account);
        const [first, second] = order === "repair first" ? [{ account }, { integration: "relay" }] : [{ integration: "relay" }, { account }];
        const { attempt } = yield* begins(bridge, first ?? { account });
        expect(yield* start(second ?? { account })).toBe(attempt);
      }),
    );
  });

  test.each(orders)("for several accounts stay apart, also for an assistant, and both show a step at once: %s", (order) => {
    const bridge = scriptedBridge({ accounts: "several" });
    return withBridges("accounts-several", { relay: bridge }, ({ begins, beginsFor, connects, connected, disconnect, step }) =>
      Effect.gen(function* () {
        const account = yield* connected(bridge, { integration: "relay" }, "ann");
        yield* disconnect(account);
        const guest = guestWith("default", [account]);
        const asked = order === "repair first" ? { attempt: undefined } : yield* beginsFor(bridge, guest, { integration: "relay" });
        const unread = yield* Effect.result(connects.startFor(guest, { account }));
        const repair = yield* begins(bridge, { account });
        const added = asked.attempt === undefined ? yield* beginsFor(bridge, guest, { integration: "relay" }) : { attempt: asked.attempt, run: bridge.runs.at(-2) };
        const joined = yield* connects.startFor(guest, { account });
        for (const { attempt, run } of [repair, added]) {
          run?.offers(codeStep("c-1"));
          yield* step(attempt);
        }
        expect({ unread: unread._tag, joined: joined.attempt === repair.attempt, apart: repair.attempt !== added.attempt }).toEqual({ unread: "Failure", joined: true, apart: true });
      }),
    );
  });

  test.each([0, 1] as const)("for two accounts of one site answer the assistant that manages the account, and no other one (%i first)", (first) => {
    const bridge = scriptedBridge({ accounts: "several" });
    return withBridges("accounts-two-assistants", { relay: bridge }, ({ begins, connects, connected, disconnect }) =>
      Effect.gen(function* () {
        const accounts = [yield* connected(bridge, { integration: "relay" }, "ann"), yield* connected(bridge, { integration: "relay" }, "bob")];
        for (const account of accounts) yield* disconnect(account);
        const held: Array<{ readonly attempt: string; readonly guest: ReturnType<typeof guestWith>; readonly joined: string }> = [];
        for (const [place, account] of (first === 0 ? accounts : accounts.toReversed()).entries()) {
          const { attempt } = yield* begins(bridge, { account });
          const guest = guestWith(`assistant-${place}`, [account]);
          held.push({ attempt, guest, joined: (yield* connects.startFor(guest, { account })).attempt });
        }
        const [one, two] = held;
        if (one === undefined || two === undefined) throw new Error("A sign-in is missing.");
        const crossed = [yield* Effect.flip(connects.followFor(one.guest, two.attempt)), yield* Effect.flip(connects.followFor(two.guest, one.attempt))];
        expect({ own: held.map(({ attempt, joined }) => attempt === joined), apart: one.attempt !== two.attempt, crossed }).toEqual({ own: [true, true], apart: true, crossed: [{ _tag: "ReceiptUnavailable" }, { _tag: "ReceiptUnavailable" }] });
      }),
    );
  });

  test("connect as many accounts as the bridge allows, and an account that an assistant cannot see stops its start only where there is one", () => {
    const [one, several] = [scriptedBridge(), scriptedBridge({ accounts: "several" })];
    return withBridges("accounts-limit", { one, several }, ({ connected, connects, beginsFor, accounts }) =>
      Effect.gen(function* () {
        yield* connected(one, { integration: "one" }, "ann");
        yield* connected(several, { integration: "several" }, "ann");
        yield* connected(several, { integration: "several" }, "bob");
        const limit = yield* Effect.flip(connects.start({ integration: "one" }));
        const hidden = yield* Effect.flip(connects.startFor(guestWith("default", []), { integration: "one" }));
        const { attempt } = yield* beginsFor(several, guestWith("default", []), { integration: "several" });
        expect({ limit, hidden, runs: one.runs.length, started: attempt !== "", accounts: (yield* accounts).length }).toEqual({ limit: { _tag: "AccountLimitReached" }, hidden: { _tag: "GrantDenied" }, runs: 1, started: true, accounts: 3 });
      }),
    );
  });
});

describe("a repair of an account of a bridge", () => {
  test("connects the same person, and another person or the same id at another place changes nothing", () => {
    const bridge = scriptedBridge({ accounts: "several" });
    return withBridges("accounts-person", { relay: bridge }, ({ begins, connected, word, registry }) =>
      Effect.gen(function* () {
        const account = yield* connected(bridge, { integration: "relay" }, "ann");
        const before = yield* registry.known;
        const ended: Array<unknown> = [];
        for (const identity of [
          { authority: "relay.example", subject: "bob" },
          { authority: "other.example", subject: "ann" },
        ]) {
          const { attempt, run } = yield* begins(bridge, { account });
          run.ends({ _tag: "Proven", identity });
          ended.push(yield* word(attempt, "AccountIdentityMismatch"));
        }
        const unchanged = Bun.deepEquals(before, yield* registry.known);
        const { attempt, run } = yield* begins(bridge, { account });
        run.ends(proven());
        expect({ ended: ended.length, unchanged, run: run.account, back: yield* word(attempt, "connected") }).toEqual({ ended: 2, unchanged: true, run: account, back: { state: "connected", attempt, account } });
      }),
    );
  });
});

describe("an assistant", () => {
  test("that starts again gets a recorded refusal for 600 seconds, and a new attempt after an expired one", () => {
    const bridge = scriptedBridge();
    const guest = guestWith("default", []);
    return withBridges("accounts-again", { relay: bridge }, ({ beginsFor, begins, connects, word }) =>
      Effect.gen(function* () {
        const expired = yield* beginsFor(bridge, guest, { integration: "relay" });
        expired.run.ends({ _tag: "WaitEnded", cause: "expired" });
        yield* word(expired.attempt, "expired");
        const refused = yield* beginsFor(bridge, guest, { integration: "relay" });
        refused.run.ends({ _tag: "Unproven", reason: "Unauthenticated" });
        yield* word(refused.attempt, "refused");
        const again = yield* connects.startFor(guest, { integration: "relay" });
        yield* settled;
        const runs = bridge.runs.length;
        yield* TestClock.adjust(600_000);
        const later = yield* beginsFor(bridge, guest, { integration: "relay" });
        later.run.ends({ _tag: "Unproven", reason: "Unauthenticated" });
        yield* word(later.attempt, "refused");
        const person = yield* begins(bridge, { integration: "relay" });
        expect({ again, runs, attempts: new Set([expired, refused, later, person].map(({ attempt }) => attempt)).size }).toEqual({ again: { state: "refused", attempt: refused.attempt }, runs: 2, attempts: 4 });
      }),
    );
  });

  test.each([
    ["another assistant", "GrantDenied", 0],
    ["the person", "opening", 1],
  ] as const)("without the right to the proven account stays refused for 600 seconds, and after an attempt of %s its next start ends with %s", (whose, word, more) => {
    const bridge = scriptedBridge({ accounts: "several" });
    return withBridges("accounts-denied", { relay: bridge }, ({ beginsFor, begins, connected, connects, word: reads }) =>
      Effect.gen(function* () {
        const account = yield* connected(bridge, { integration: "relay" }, "ann");
        yield* TestClock.adjust(1_000);
        const guest = guestWith("work", []);
        const denied = yield* beginsFor(bridge, guest, { integration: "relay" });
        denied.run.ends({ _tag: "Proven", identity: { authority: "relay.example", subject: "ann" } });
        yield* reads(denied.attempt, "GrantDenied");
        yield* TestClock.adjust(1_000);
        const between = yield* whose === "the person" ? begins(bridge, { integration: "relay" }) : beginsFor(bridge, guestWith("home", [account]), { integration: "relay" });
        between.run.ends({ _tag: "WaitEnded", cause: "expired" });
        yield* reads(between.attempt, "expired");
        const before = bridge.runs.length;
        const next = yield* Effect.result(connects.startFor(guest, { integration: "relay" }));
        yield* more > 0 ? until(Effect.sync(() => bridge.runs.length > before)) : settled;
        expect({ next: wordOf(Result.isSuccess(next) ? next.success : next.failure), runs: bridge.runs.length - before }).toEqual({ next: word, runs: more });
      }),
    );
  });

  test("follows a step by its id, a step that is over refuses it, and another assistant reads nothing of it", () => {
    const bridge = scriptedBridge();
    const guest = guestWith("default", []);
    return withBridges("accounts-follow", { relay: bridge }, ({ beginsFor, connects, step }) =>
      Effect.gen(function* () {
        const { attempt, run } = yield* beginsFor(bridge, guest, { integration: "relay" });
        run.offers(codeStep("c-1"));
        const code = yield* step(attempt);
        const shown = yield* Effect.flip(connects.followFor(guest, attempt, undefined, code));
        run.offers(pinStep());
        const moved = yield* connects.followFor(guest, attempt, "step", code);
        const asks = yield* connects.followFor(guest, attempt, undefined, stepOf(moved)?.id);
        const other = yield* Effect.flip(connects.followFor(guestWith("work", []), attempt));
        expect({ other: other._tag, shown: shown._tag, moved: stepOf(moved)?.kind, asks: stepOf(asks)?.kind }).toEqual({ other: "ReceiptUnavailable", shown: "InputInvalid", moved: "input", asks: "input" });
      }),
    );
  });

  test("reads nothing more of its repair once it may no longer manage the account, before and after the end", () => {
    const bridge = scriptedBridge({ accounts: "several" });
    return withBridges("accounts-unmanaged", { relay: bridge }, ({ beginsFor, connected, followsFor, signsOut, word }) =>
      Effect.gen(function* () {
        const account = yield* connected(bridge, { integration: "relay" }, "ann");
        yield* signsOut(account);
        const [manages, sees] = [guestWith("default", [account]), guestWith("default", [], [account])];
        const { attempt, run } = yield* beginsFor(bridge, manages, { account });
        const before = yield* followsFor(sees, attempt);
        run.ends(proven());
        const end = yield* word(attempt, "connected");
        const unreadable = { _tag: "ReceiptUnavailable" } as const;
        expect({ before, after: yield* followsFor(sees, attempt), managed: yield* followsFor(manages, attempt) }).toEqual({ before: unreadable, after: unreadable, managed: end });
      }),
    );
  });
});

describe("a call that names a step of an ended sign-in", () => {
  const gone = { _tag: "ReceiptUnavailable" } as const;
  const reads = ({ follow, followsFor, answer }: StepsWorld, guest: Guest, attempt: string, step: string) => Effect.all([follow(attempt, undefined, step), followsFor(guest, attempt, undefined, step), answer(attempt, step, { pin: "1" })]);

  test.each([
    ["connected", proven()],
    ["refused", { _tag: "Unproven", reason: "Unauthenticated" }],
    ["cancelled", undefined],
  ] as const)("reads its end, takes no value and tells another assistant nothing, also after a restart: %s", async (word, end) => {
    const [before, after] = [scriptedBridge(), scriptedBridge()];
    const guest = guestWith("default", []);
    const attempt = Bun.randomUUIDv7("hex", began);
    const first = await withBridges("accounts-ended", { relay: before }, (world) =>
      Effect.gen(function* () {
        const { run } = yield* world.beginsFor(before, guest, { integration: "relay" }, attempt);
        run.offers(pinStep());
        const step = yield* world.step(attempt);
        if (end === undefined) yield* world.cancels(attempt);
        else run.ends(end);
        yield* world.word(attempt, word);
        const seen = yield* reads(world, guest, attempt, step);
        const other = yield* world.followsFor(guestWith("work", []), attempt, undefined, step);
        yield* world.close;
        return { root: world.root, step, seen, other };
      }),
    );
    const [again, late] = await withBridges("accounts-ended", { relay: after }, (world) => Effect.all([world.followsFor(guest, attempt, undefined, first.step), Effect.andThen(TestClock.adjust(600_001), reads(world, guest, attempt, first.step))]), { root: first.root, at: began + 5_000 });
    expect({ seen: first.seen.map(wordOf), other: first.other, again: wordOf(again), late, taken: before.last().answers }).toEqual({ seen: [word, word, word], other: gone, again: word, late: [gone, gone, gone], taken: [] });
  });
});

describe("the hint about the device on the phone", () => {
  test("names the place of the first code from then on, and is absent before it", () => {
    const bridge = scriptedBridge();
    return withBridges("accounts-hint", { relay: bridge }, ({ begins, connects, step }) =>
      Effect.gen(function* () {
        const { attempt, run } = yield* begins(bridge, { integration: "relay" });
        const hints: Array<string | undefined> = [];
        const hint = Effect.map(connects.running, ([held]) => void hints.push(held?.showedCode));
        yield* hint;
        let known: string | undefined;
        for (const offered of [pinStep(), codeStep("c-1"), pinStep()]) {
          run.offers(offered);
          known = yield* step(attempt, known);
          yield* hint;
        }
        expect(hints).toEqual([undefined, undefined, "Linked devices", "Linked devices"]);
      }),
    );
  });
});

test("an assistant, the record of the device and the log learn no code, link or address of a step", async () => {
  const root = scratch("accounts-assistant");
  writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: [{ id: "default", desktopControl: true }] }));
  const bridge = scriptedBridge();
  const engine = await connectEngineAt(root, scriptedBrowser(root), { chromes: [], sources: { of: (integration) => (integration === "relay" ? Option.some(bridge.source) : Option.none()) } });
  engines.push(engine);
  await grantOver(engine.target, { principal: { entry: "stdio", profile: "default" }, selection: { kind: "namedAccounts" }, newTools: "level", known: [], entries: [] });
  const { called } = await assistantAt(engine.target);
  const asks = async (input: Parameters<typeof called>[1]) => (await called("ownmcp_account_connect", input)).result?.["structuredContent"];
  const heard: Array<unknown> = [await asks({ integration: "relay" })];
  await reached(async () => bridge.runs.length === 1);
  const { attempt } = bridge.last();
  for (const offered of [codeStep("canary-code", undefined, "https://school.example/canary-link"), pageStep("https://school.example/login?passport=canary-passport")]) {
    const before = Reflect.get(Object(heard.at(-1)), "step")?.id;
    bridge.last().offers(offered);
    await reached(async () => Reflect.get(Object(heard[heard.push(await asks({ form: "follow", attempt })) - 1]), "step")?.id !== before);
  }
  bridge.last().ends({ _tag: "Unproven", reason: "Unauthenticated" });
  await reached(async () => Reflect.get(Object(heard[heard.push(await asks({ form: "follow", attempt })) - 1]), "state") === "refused");
  const activity = await callAction(engine.target, "activity device", {});
  const text = JSON.stringify([heard, activity, engine.logs]);
  const states = JSON.stringify(activity);
  expect({ leaked: text.includes("canary"), kinds: new Set(heard.map((state) => Reflect.get(Object(state), "step")?.kind)), recorded: states.includes('"state":"opening"') }).toEqual({ leaked: false, kinds: new Set([undefined, "display", "browser"]), recorded: true });
});

test.each([
  ["one", "AccountLimitReached"],
  ["several", "opening"],
] as const)("the list of integrations says that a site takes %s, and a second sign-in there ends with %s", async (accounts, word) => {
  const bridge = scriptedBridge({ accounts });
  const root = scratch("accounts-listed");
  const engine = await connectEngineAt(root, scriptedBrowser(root), { chromes: [], sources: { of: (integration) => (integration === "site" ? Option.some(bridge.source) : Option.none()) } });
  engines.push(engine);
  const first = await engine.send({ integration: "site" });
  await reached(async () => bridge.runs.length === 1);
  bridge.last().ends(proven());
  const { attempt } = bridge.last();
  await reached(async () => Reflect.get(await engine.send({ form: "follow", attempt }), "state") === "connected");
  const { integrations } = Schema.decodeUnknownSync(IntegrationList)(await callAction(engine.target, "integration list", {}));
  const second = await engine.send({ integration: "site" });
  expect({ first: Reflect.get(first, "state"), listed: integrations.map(({ integration, accounts }) => [integration, accounts]), second: Reflect.get(second, "state") ?? Reflect.get(second, "error") }).toEqual({ first: "opening", listed: [["site", accounts], ["site-open", "one"]], second: word });
});
