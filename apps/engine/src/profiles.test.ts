import { describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import promises from "node:fs/promises";
import path from "node:path";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { Grant, Level, Principal } from "@ownmcp.dev/contracts/grant";
import { Clock, DateTime, Deferred, Effect, Fiber, Layer, Logger, Option, Result, Stream } from "effect";
import { checkGrant, type CurrentTool, listed, type Resource, resourceLevel } from "@ownmcp.dev/core/grant";
import { onDisk } from "../test/full-disk.ts";
import { scratch } from "../test/harness.ts";
import { Accounts } from "./admission.ts";
import { accountsOf } from "../test/admission-seams.ts";
import { noEdit, regranted } from "../test/grants.ts";
import { type Moving, moving } from "../test/tailscale-route/issuer.ts";
import { closedGrant, type Connection, freshGrant, layerProfiles, Profiles, stdio } from "./profiles.ts";

const withoutGrants = {
  profiles: [
    { id: "default", label: "first-assistant", usedAt: "2026-12-01T09:30:00.000Z", desktopControl: true },
    { id: "work", desktopControl: false },
  ],
};

const gone = Effect.succeed({ state: "already_absent" as const, destination: "" });

const storeWith = (contents: object | string) => {
  const file = path.join(scratch("profiles"), "profiles.json");
  fs.writeFileSync(file, typeof contents === "string" ? contents : JSON.stringify(contents));
  return file;
};

const opened = <A, E>(file: string, program: Effect.Effect<A, E>, inventory: ReadonlyArray<Resource> = []) =>
  Effect.runPromise(Effect.provide(program, layerProfiles(file).pipe(Layer.provide(accountsOf(inventory)))));

const granted = (profile: string): Grant => ({
  principal: { entry: "stdio", profile },
  selection: { kind: "allAccounts", defaultLevel: "readWrite" },
  newTools: "level",
  known: [],
  entries: [{ kind: "account", account: "a1", integration: "site", level: "read", exceptions: ["site_message_send"] }],
});

const tagOf = <A, E extends { readonly _tag: string }>(result: Result.Result<A, E>) => Result.match(result, { onFailure: (error) => error._tag, onSuccess: () => "saved" });

const grantsOf = (profiles: Profiles) => Effect.all({ default: profiles.grant(stdio("default")), work: profiles.grant(stdio("work")) });

describe("grant storage", () => {
  test("a store written by the previous release, whose grant entries name no kind, loads with account entries that decide as before", async () => {
    const stored = {
      profiles: [{ id: "default", desktopControl: true }, { id: "work", desktopControl: true }],
      grants: [
        {
          principal: { entry: "stdio", profile: "work" },
          selection: { kind: "allAccounts", defaultLevel: "readWrite" },
          tools: { kind: "all" },
          entries: [{ account: "a1", integration: "site", level: "read", exceptions: ["site_message_send"] }],
        },
      ],
    };
    const file = storeWith(stored);
    const work = await opened(file, Effect.flatMap(Profiles, (profiles) => profiles.grant(stdio("work"))));
    const held = [{ kind: "account", account: "a1", integration: "site" }, { kind: "account", account: "a2", integration: "site" }] as const;
    const tools = [{ name: "site_messages_list", effect: "read", integration: "site" }, { name: "site_message_send", effect: "write", integration: "site" }] as const;
    const decide = (tool: string, account: string) => Result.match(checkGrant(work, held, tools, { tool, account }), { onFailure: (refusal) => refusal._tag, onSuccess: () => "allowed" });
    expect({
      work,
      decisions: [decide("site_messages_list", "a1"), decide("site_message_send", "a1"), decide("site_message_send", "a2")],
    }).toEqual({ work: granted("work"), decisions: ["allowed", "GrantDenied", "allowed"] });
  });

  test("keeps a grant of the desktop beside the profile grants across a later profile grant and a restart, and refuses a grant of an unknown profile", async () => {
    const file = storeWith(withoutGrants);
    const desktop: Grant = { ...granted("work"), principal: { entry: "desktop" } };
    const refused = await opened(
      file,
      Effect.gen(function* () {
        const profiles = yield* Profiles;
        yield* regranted(desktop);
        yield* regranted(granted("work"));
        return tagOf(yield* Effect.result(regranted(granted("ghost"))));
      }),
    );
    const reloaded = await opened(file, Effect.flatMap(Profiles, (profiles) => Effect.all({ desktop: profiles.grant({ entry: "desktop" }), work: profiles.grant(stdio("work")), default: profiles.grant(stdio("default")) })));
    expect({ refused, reloaded }).toEqual({ refused: "InputInvalid", reloaded: { desktop, work: granted("work"), default: closedGrant(stdio("default")) } });
  });

  test("a store without grants loads with a grant per profile that grants no account, and keeps its profiles", async () => {
    const file = storeWith(withoutGrants);
    const loaded = await opened(
      file,
      Effect.gen(function* () {
        const profiles = yield* Profiles;
        return { grants: yield* grantsOf(profiles), profiles: (yield* profiles.all).map((profile) => ({ ...profile, usedAt: profile.usedAt?.toString() })) };
      }),
    );
    expect(loaded).toEqual({
      grants: { default: closedGrant(stdio("default")), work: closedGrant(stdio("work")) },
      profiles: [
        { id: "default", label: "first-assistant", usedAt: expect.stringContaining("2026-12-01T09:30:00"), desktopControl: true },
        { id: "work", desktopControl: false, usedAt: undefined },
      ],
    });
  });

  test("a grant survives a restart beside the labels, times of use and switches of every profile", async () => {
    const file = storeWith(withoutGrants);
    await opened(file, regranted(granted("work")));
    const reloaded = await opened(
      file,
      Effect.gen(function* () {
        const profiles = yield* Profiles;
        return { grants: yield* grantsOf(profiles), profiles: (yield* profiles.all).map(({ id, label, desktopControl }) => ({ id, label, desktopControl })) };
      }),
    );
    expect(reloaded).toEqual({
      grants: { default: closedGrant(stdio("default")), work: granted("work") },
      profiles: [
        { id: "default", label: "first-assistant", desktopControl: true },
        { id: "work", label: undefined, desktopControl: false },
      ],
    });
  });

  test("a disconnected profile has no right in any check, keeps its saved ones over a restart and has them again once it is opened", async () => {
    const file = storeWith(withoutGrants);
    await opened(file, regranted(granted("work")));
    const rights = Effect.gen(function* () {
      const profiles = yield* Profiles;
      return { checked: yield* grantsOf(profiles), saved: (yield* profiles.access(stdio("work"))).grant };
    });
    const ended = await opened(file, Effect.andThen(Effect.flatMap(Profiles, ({ disconnect }) => disconnect({ program: "claude-code", entries: { "claude-code": ["work"] }, withOthers: false }, () => gone)), rights));
    const restarted = await opened(file, rights);
    const again = await opened(file, Effect.andThen(Effect.flatMap(Profiles, ({ open }) => open("work", "claude-code")), rights));
    const without = { checked: { default: closedGrant(stdio("default")), work: closedGrant(stdio("work")) }, saved: granted("work") };
    expect({ ended, restarted, again }).toEqual({ ended: without, restarted: without, again: { checked: { ...without.checked, work: granted("work") }, saved: granted("work") } });
  });

  test("the end of a connection waits for a step that runs, and a call from before it stays refused after the next connection", async () => {
    const seen = await opened(
      storeWith(withoutGrants),
      Effect.gen(function* () {
        const { connectionOf, disconnect, open } = yield* Profiles;
        const outcome = (connection: Connection) => Effect.map(Effect.result(connection.during("refused")(Effect.succeed("ran"))), Result.merge);
        yield* open("work", "claude-code");
        const before = yield* connectionOf("work");
        const [begun, release] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        const step = yield* Effect.forkChild(before.during("refused")(Effect.andThen(Deferred.succeed(begun, undefined), Deferred.await(release))));
        yield* Deferred.await(begun);
        let ended = false;
        const ending = yield* Effect.forkChild(Effect.tap(disconnect({ program: "claude-code", entries: {}, withOthers: false }, () => gone), () => Effect.sync(() => (ended = true))));
        while ((yield* outcome(before)) === "ran") yield* Effect.sleep(5);
        yield* Effect.sleep(50);
        const whileItRuns = ended;
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(step);
        yield* Fiber.join(ending);
        yield* open("work", "claude-code");
        return { whileItRuns, before: yield* outcome(before), next: yield* outcome(yield* connectionOf("work")) };
      }),
    );
    expect(seen).toEqual({ whileItRuns: false, before: "refused", next: "ran" });
  });

  test("a second end waits for a step on a former profile too, wherever the first one was interrupted", async () => {
    const early: Array<number> = [];
    for (let at = 0; at < 60; at += 1) {
      const answeredEarly = await opened(
        storeWith(withoutGrants),
        Effect.gen(function* () {
          const { connectionOf, disconnect, open } = yield* Profiles;
          yield* open("default", "claude-code");
          const former = yield* connectionOf("default");
          yield* open("work", "claude-code");
          const [begun, release] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
          yield* Effect.forkChild(former.during("refused")(Effect.andThen(Deferred.succeed(begun, undefined), Deferred.await(release))));
          yield* Deferred.await(begun);
          const ending = disconnect({ program: "claude-code", entries: {}, withOthers: false }, () => gone);
          const first = yield* Effect.forkChild(ending);
          if (at < 40) for (let turn = 0; turn < at; turn += 1) yield* Effect.yieldNow;
          else yield* Effect.sleep(at - 39);
          yield* Fiber.interrupt(first);
          let ended = false;
          const second = yield* Effect.forkChild(Effect.tap(ending, () => Effect.sync(() => (ended = true))));
          yield* Effect.sleep(20);
          const whileItRuns = ended;
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(second);
          return whileItRuns || former.open();
        }),
      );
      if (answeredEarly) early.push(at);
    }
    expect(early).toEqual([]);
  });

  test("the end of a program waits for a step on a profile that it left and that the end of another program closed", async () => {
    const answers = await opened(
      storeWith(withoutGrants),
      Effect.gen(function* () {
        const { connectionOf, disconnect, open } = yield* Profiles;
        yield* open("work", "claude-code");
        yield* open("work", "codex-cli");
        const former = yield* connectionOf("work");
        yield* open("codex-cli", "codex-cli");
        const [begun, release] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        yield* Effect.forkChild(former.during("refused")(Effect.andThen(Deferred.succeed(begun, undefined), Deferred.await(release))));
        yield* Deferred.await(begun);
        const answered: Array<string> = [];
        const ending = (program: string) => Effect.forkChild(Effect.tap(disconnect({ program, entries: {}, withOthers: false }, () => gone), () => Effect.sync(() => answered.push(program))));
        const fibers = [yield* ending("claude-code"), yield* ending("codex-cli")];
        yield* Effect.sleep(20);
        const whileItRuns = [...answered];
        yield* Deferred.succeed(release, undefined);
        yield* Effect.forEach(fibers, Fiber.join);
        return { whileItRuns, after: answered.toSorted() };
      }),
    );
    expect(answers).toEqual({ whileItRuns: [], after: ["claude-code", "codex-cli"] });
  });

  const failed = Effect.fail<CatalogError>({ _tag: "NameInUse" });

  const closedStore = { ...withoutGrants, profiles: [{ id: "default", desktopControl: true }, { id: "work", desktopControl: true, disconnected: true }], grants: [granted("work")], chosen: { "claude-code": "work", "codex-cli": "work" }, connected: { "claude-code": [], "codex-cli": ["work"] } };

  const tried = <A, E>(profiles: Profiles, program: string, work: (ready: Effect.Effect<void, CatalogError>) => Effect.Effect<A, E>) => Effect.flatMap(profiles.trying("work", program), (trial) => trial(work, () => true));

  const during = (connection: Connection) => Effect.map(Effect.result(connection.during("refused")(Effect.succeed("ran"))), Result.merge);

  const stateIn = Effect.gen(function* () {
    const profiles = yield* Profiles;
    const all = yield* profiles.all;
    return { profiles: all.map(({ id, disconnected = false }) => [id, disconnected]), work: (yield* profiles.grant(stdio("work"))).selection.kind, chosen: yield* profiles.chosenFor("claude-code"), program: (yield* profiles.programsOf)("work") };
  });

  test("a connect that fails closes a profile that was closed before, refuses the connection that got in, and each end after it waits for the running step", async () => {
    const file = storeWith(closedStore);
    const seen = await opened(
      file,
      Effect.gen(function* () {
        const profiles = yield* Profiles;
        const { connectionOf, disconnect } = profiles;
        const [begun, release] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        const before = yield* stateIn;
        let connection: Connection | undefined;
        const outcome = yield* Effect.result(
          tried(profiles, "claude-code", (ready) =>
            Effect.gen(function* () {
              yield* ready;
              connection = yield* connectionOf("work");
              yield* Effect.forkDetach(connection.during("refused")(Effect.andThen(Deferred.succeed(begun, undefined), Deferred.await(release))));
              yield* Deferred.await(begun);
              return yield* failed;
            }),
          ),
        );
        const after = yield* stateIn;
        const refused = connection === undefined ? "none" : yield* during(connection);
        const answered: Array<string> = [];
        const ending = (program: string) => Effect.forkChild(Effect.tap(disconnect({ program, entries: {}, withOthers: true }, () => gone), () => Effect.sync(() => answered.push(program))));
        const fibers = [yield* ending("claude-code"), yield* ending("codex-cli")];
        yield* Effect.sleep(20);
        const whileItRuns = [...answered];
        yield* Deferred.succeed(release, undefined);
        yield* Effect.forEach(fibers, Fiber.join);
        return { failed: tagOf(outcome), restored: JSON.stringify(after) === JSON.stringify(before), work: after.work, refused, whileItRuns };
      }),
    );
    expect(seen).toEqual({ failed: "NameInUse", restored: true, work: "namedAccounts", refused: "refused", whileItRuns: [] });
  });

  test("a connect that fails leaves a profile that was open before open, with its connection and its former choice", async () => {
    const seen = await opened(
      storeWith(withoutGrants),
      Effect.gen(function* () {
        const profiles = yield* Profiles;
        const { open, connectionOf } = profiles;
        yield* open("work", "codex-cli");
        yield* open("default", "claude-code");
        const connection = yield* connectionOf("work");
        const before = yield* stateIn;
        yield* Effect.result(tried(profiles, "claude-code", (ready) => Effect.andThen(ready, failed)));
        return { restored: JSON.stringify(yield* stateIn) === JSON.stringify(before), connection: yield* during(connection) };
      }),
    );
    expect(seen).toEqual({ restored: true, connection: "ran" });
  });

  test.each<readonly [string, object]>([
    ["a profile that is new", { ...closedStore, profiles: [{ id: "default", desktopControl: true }], grants: [], chosen: {}, connected: {} }],
    ["a profile that was closed before", closedStore],
    ["a profile that was closed before and has an older answer", { ...closedStore, profiles: [{ id: "default", desktopControl: true }, { id: "work", label: "Codex", usedAt: "2026-12-01T09:30:00.000Z", answeredAt: "2026-12-01T09:31:00.000Z", desktopControl: true, disconnected: true }] }],
  ])("a connect that fails after an answer leaves %s as it was, in the engine and in the file", async (_, store) => {
    const file = storeWith(store);
    const whole = Effect.flatMap(Profiles, (profiles) => Effect.map(Effect.all([profiles.all, profiles.grant(stdio("work")), stateIn]), (all) => JSON.parse(JSON.stringify(all))));
    const seen = await opened(
      file,
      Effect.gen(function* () {
        const profiles = yield* Profiles;
        const before = yield* whole;
        let trial: unknown;
        yield* Effect.result(
          tried(profiles, "claude-code", (ready) =>
            Effect.gen(function* () {
              yield* ready;
              yield* profiles.used("work", Option.some("claude-code"));
              yield* profiles.answered("work");
              trial = Option.map(yield* profiles.find("work"), ({ label, answeredAt }) => [label, answeredAt !== undefined && DateTime.formatIso(answeredAt) > "2026-12-02"]);
              return yield* failed;
            }),
          ),
        );
        return { before, trial, after: yield* whole };
      }),
    );
    expect({ ...seen, file: await opened(file, whole) }).toEqual({ before: seen.before, trial: Option.some(["claude-code", true]), after: seen.before, file: seen.before });
  });

  test("a connect that fails keeps the answer that another assistant got on its open profile", async () => {
    const seen = await opened(
      storeWith(withoutGrants),
      Effect.gen(function* () {
        const profiles = yield* Profiles;
        yield* profiles.open("work", "codex-cli");
        yield* Effect.result(tried(profiles, "claude-code", (ready) => Effect.andThen(Effect.andThen(ready, profiles.answered("work")), failed)));
        return Option.map(yield* profiles.find("work"), ({ answeredAt, disconnected = false }) => ({ answered: answeredAt !== undefined, disconnected }));
      }),
    );
    expect(seen).toEqual(Option.some({ answered: true, disconnected: false }));
  });

  test("a profile that was closed stays closed in the file until its connect succeeds, so an engine that stops before leaves no access", async () => {
    const file = storeWith(closedStore);
    const openIn = () => opened(file, Effect.map(stateIn, ({ profiles }) => profiles.some(([id, disconnected]) => id === "work" && disconnected === false)));
    let whileConnecting: boolean | undefined;
    await opened(
      file,
      Effect.flatMap(Profiles, (profiles) =>
        tried(profiles, "claude-code", (ready) =>
          Effect.gen(function* () {
            yield* ready;
            whileConnecting = yield* Effect.promise(openIn);
          }),
        ),
      ),
    );
    expect({ whileConnecting, after: await openIn() }).toEqual({ whileConnecting: false, after: true });
  });

  test("a connect that fails closes the profile also when the file cannot be saved any more", async () => {
    const seen = await opened(
      storeWith(closedStore),
      Effect.gen(function* () {
        const profiles = yield* Profiles;
        let refusal: { readonly mockRestore: () => void } | undefined;
        const unwritable = Effect.sync(() => (refusal = spyOn(promises, "rename").mockRejectedValue(Object.assign(new Error("EBUSY: resource busy or locked, rename"), { code: "EBUSY" }))));
        yield* Effect.ensuring(Effect.result(tried(profiles, "claude-code", (ready) => Effect.andThen(ready, Effect.andThen(unwritable, failed)))), Effect.sync(() => refusal?.mockRestore()));
        return (yield* stateIn).work;
      }),
    );
    expect(seen).toBe("namedAccounts");
  });

  test("an end of access during a connect stays, whether the connect succeeds or fails", async () => {
    const endedDuring = (last: Effect.Effect<void, CatalogError>) =>
      opened(
        storeWith(withoutGrants),
        Effect.gen(function* () {
          const profiles = yield* Profiles;
          yield* Effect.result(tried(profiles, "claude-code", (ready) => Effect.andThen(ready, Effect.andThen(profiles.disconnect({ program: "claude-code", entries: {}, withOthers: false }, () => gone), Effect.andThen(last, ready)))));
          return (yield* stateIn).profiles;
        }),
      );
    const ended = [["default", false], ["work", true]];
    expect(await Promise.all([endedDuring(Effect.void), endedDuring(failed)])).toEqual([ended, ended]);
  });

  const both = { ...closedStore, profiles: withoutGrants.profiles, connected: { "claude-code": ["work"], "codex-cli": ["work"] } };

  test.each<readonly [string, object, { readonly program: string; readonly withOthers: boolean }, string, boolean]>([
    ["of the assistant itself wins over the connect", closedStore, { program: "claude-code", withOthers: true }, "ConnectionEnded", true],
    ["of another assistant on the open profile wins over the connect", both, { program: "codex-cli", withOthers: true }, "ConnectionEnded", true],
    ["of another assistant on the closed profile wins over the connect", closedStore, { program: "codex-cli", withOthers: true }, "ConnectionEnded", true],
    ["that is refused because another assistant shares the profile leaves the connect", both, { program: "codex-cli", withOthers: false }, "saved", false],
    ["of an assistant on another profile leaves the connect", closedStore, { program: "grok-build", withOthers: true }, "saved", false],
  ])("an end %s that was asked for before it", async (_, stored, { program, withOthers }, expected, closed) => {
    const seen = await opened(
      storeWith(stored),
      Effect.gen(function* () {
        const profiles = yield* Profiles;
        const trial = yield* profiles.trying("work", "claude-code");
        yield* Effect.result(profiles.disconnect({ program, entries: {}, withOthers }, () => gone));
        const outcome = tagOf(yield* Effect.result(trial((ready) => ready, () => true)));
        const ended = (yield* stateIn).profiles;
        const next = tagOf(yield* Effect.result(tried(profiles, "claude-code", (ready) => ready)));
        return { outcome, ended, next, after: (yield* stateIn).profiles };
      }),
    );
    const open = [["default", false], ["work", false]];
    expect(seen).toEqual({ outcome: expected, ended: [["default", false], ["work", closed]], next: "saved", after: open });
  });

  test("an end that takes another assistant with it wins over the connect of that one to a new profile", async () => {
    const seen = await opened(
      storeWith(both),
      Effect.gen(function* () {
        const profiles = yield* Profiles;
        const trial = yield* profiles.trying("private", "claude-code");
        yield* profiles.disconnect({ program: "codex-cli", entries: {}, withOthers: true }, () => gone);
        return { outcome: tagOf(yield* Effect.result(trial((ready) => ready, () => true))), profiles: (yield* stateIn).profiles };
      }),
    );
    expect(seen).toEqual({ outcome: "ConnectionEnded", profiles: [["default", false], ["work", true]] });
  });

  test("a new connect of an assistant that an end takes with it waits until the end has left its settings", async () => {
    const seen = await opened(
      storeWith(both),
      Effect.gen(function* () {
        const profiles = yield* Profiles;
        const [leaving, go] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        const order: string[] = [];
        const ending = yield* Effect.forkChild(
          profiles.disconnect({ program: "claude-code", entries: {}, withOthers: true }, ({ others }) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(leaving, undefined);
              yield* Deferred.await(go);
              order.push(`left ${others.join()}`);
            }),
          ),
        );
        yield* Deferred.await(leaving);
        const connecting = yield* Effect.forkChild(Effect.result(tried(profiles, "codex-cli", (ready) => Effect.andThen(Effect.sync(() => void order.push("connected codex-cli")), ready))));
        yield* Effect.sleep(20);
        yield* Deferred.succeed(go, undefined);
        yield* Fiber.join(ending);
        const outcome = tagOf(yield* Fiber.join(connecting));
        return { order, outcome };
      }),
    );
    expect(seen).toEqual({ order: ["left codex-cli", "connected codex-cli"], outcome: "saved" });
  });

  test("an end wins over a connect to the closed profile that only the settings of the ended assistant name", async () => {
    const seen = await opened(
      storeWith({ ...closedStore, chosen: {}, connected: {} }),
      Effect.gen(function* () {
        const profiles = yield* Profiles;
        const trial = yield* profiles.trying("work", "claude-code");
        yield* profiles.disconnect({ program: "codex-cli", entries: { "codex-cli": ["work"] }, withOthers: true }, () => gone);
        return { outcome: tagOf(yield* Effect.result(trial((ready) => ready, () => true))), profiles: (yield* stateIn).profiles };
      }),
    );
    expect(seen).toEqual({ outcome: "ConnectionEnded", profiles: [["default", false], ["work", true]] });
  });

  test("a connect that opens the profile while an end is being saved waits for the end and then opens nothing", async () => {
    const seen = await opened(
      storeWith(withoutGrants),
      Effect.gen(function* () {
        const profiles = yield* Profiles;
        yield* profiles.open("work", "claude-code");
        const [saving, go] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
        const rename = promises.rename;
        const slow = spyOn(promises, "rename").mockImplementationOnce(async (from, to) => {
          saving.resolve();
          await go.promise;
          await rename(from, to);
        });
        const outcome = yield* tried(profiles, "claude-code", (ready) =>
          Effect.gen(function* () {
            const ending = yield* Effect.forkChild(profiles.disconnect({ program: "claude-code", entries: {}, withOthers: false }, () => gone));
            yield* Effect.promise(() => saving.promise);
            const opening = yield* Effect.forkChild(Effect.result(ready));
            yield* Effect.sleep(20);
            go.resolve();
            yield* Fiber.join(ending);
            return tagOf(yield* Fiber.join(opening));
          }),
        ).pipe(Effect.ensuring(Effect.sync(() => slow.mockRestore())));
        return { outcome, profiles: (yield* stateIn).profiles };
      }),
    );
    expect(seen).toEqual({ outcome: "ConnectionEnded", profiles: [["default", false], ["work", true]] });
  });

  test("two connects to one closed profile at the same time that both fail leave it closed", async () => {
    const seen = await opened(
      storeWith(closedStore),
      Effect.gen(function* () {
        const profiles = yield* Profiles;
        const begun = yield* Deferred.make<void>();
        const first = tried(profiles, "claude-code", (ready) => ready.pipe(Effect.andThen(Deferred.succeed(begun, undefined)), Effect.andThen(Effect.sleep(20)), Effect.andThen(failed)));
        const second = tried(profiles, "codex-cli", (ready) => Effect.sleep(60).pipe(Effect.andThen(ready), Effect.andThen(failed)));
        yield* Effect.all([Effect.result(first), Effect.andThen(Deferred.await(begun), Effect.result(second))], { concurrency: "unbounded" });
        return (yield* stateIn).work;
      }),
    );
    expect(seen).toBe("namedAccounts");
  });

  test("a stored grant of a profile that does not exist is dropped, and an unreadable store grants no account", async () => {
    const orphaned = storeWith({ ...withoutGrants, grants: [granted("work"), granted("ghost")] });
    await opened(orphaned, Effect.flatMap(Profiles, (profiles) => profiles.setGroup("default", true)));
    const written = JSON.parse(fs.readFileSync(orphaned, "utf8")) as { readonly grants: readonly Grant[] };
    const unreadable = storeWith("{ not json");
    const afterDamage = await opened(unreadable, Effect.flatMap(Profiles, grantsOf));
    expect({ written: written.grants.map((grant) => grant.principal.profile), afterDamage }).toEqual({
      written: ["default", "work"],
      afterDamage: { default: closedGrant(stdio("default")), work: closedGrant(stdio("work")) },
    });
  });

  const registered = (letter: string): Grant => ({ ...granted("work"), principal: { entry: "tailscale", issuer: "https://studio.tail1234.ts.net", clientId: letter.repeat(22) } });

  const saved = (file: string): { readonly profiles: ReadonlyArray<object>; readonly grants: ReadonlyArray<Grant> } => JSON.parse(fs.readFileSync(file, "utf8"));

  test("a stored profile, its grant and the grant of the desktop stay as they are after a start and a save", async () => {
    const first = { id: "default", label: "first-assistant", usedAt: "2026-12-01T09:30:00.000Z", desktopControl: true };
    const work = { id: "work", desktopControl: false, disconnected: true };
    const ofDesktop: Grant = { ...granted("work"), principal: { entry: "desktop" } };
    const stored = {
      profiles: [first, work],
      grants: [granted("default"), granted("work"), ofDesktop],
      chosen: { "claude-code": "default" },
      connected: { "claude-code": ["default"] },
    };
    const numbers = { grantCounter: expect.any(Number), grantGenerations: { "stdio:default": expect.any(Number), "stdio:work": expect.any(Number), desktop: expect.any(Number) } };
    const file = storeWith(stored);
    const held = await opened(file, Effect.flatMap(Profiles, (profiles) => Effect.tap(Effect.all([profiles.grant(stdio("default")), profiles.grant({ entry: "desktop" })]), profiles.setGroup("work", true))));
    expect({ held, saved: saved(file) }).toEqual({ held: [granted("default"), ofDesktop], saved: { ...stored, profiles: [first, { ...work, desktopControl: true }], ...numbers } });
  });

  test("the grant of a registration stays in the file unchanged and opens nothing", async () => {
    const grant = registered("A");
    const file = storeWith({ ...withoutGrants, grants: [granted("work"), grant] });
    const held = await opened(
      file,
      Effect.gen(function* () {
        const profiles = yield* Profiles;
        yield* profiles.setGroup("work", true);
        const [streamed] = yield* Stream.runCollect(Stream.take(profiles.grants(grant.principal), 1));
        return { grant: yield* profiles.grant(grant.principal), streamed };
      }),
    );
    expect({ held, saved: saved(file).grants }).toEqual({ held: { grant: closedGrant(grant.principal), streamed: closedGrant(grant.principal) }, saved: [closedGrant(stdio("default")), granted("work"), grant] });
  });

  test("the rows of a missing profile and the repeated rows are left out with one line for each kind that has their number and no name", async () => {
    const lines: Array<string> = [];
    const logger = Logger.layer([Logger.make(({ message }) => void lines.push(String(message)))]);
    const read = (grants: ReadonlyArray<Grant>) => {
      const file = storeWith({ ...withoutGrants, grants });
      return Effect.runPromise(
        Effect.flatMap(Profiles, (profiles) => Effect.andThen(profiles.setGroup("work", true), profiles.grant(stdio("work")))).pipe(Effect.provide(layerProfiles(file).pipe(Layer.provide(accountsOf([])), Layer.provideMerge(logger)))),
      ).then((work) => ({ work, rows: saved(file).grants.length, lines: lines.splice(0).map((line) => line.replace(file, "")) }));
    };
    const repeated = { ...registered("A"), entries: [] };
    const left = await read([granted("ghost"), granted("work"), closedGrant(stdio("work")), granted("phantom"), registered("A"), registered("B"), repeated, repeated]);
    const whole = await read([granted("work"), registered("A"), registered("B")]);
    expect({ left: { ...left, lines: left.lines.map((line) => line.match(/\d+/gu)) }, whole }).toEqual({ left: { work: granted("work"), rows: 4, lines: [["2"], ["3"]] }, whole: { work: granted("work"), rows: 4, lines: [] } });
    expect(left.lines.filter((line) => /ghost|phantom|work|tail1234|AAAA|BBBB/u.test(line))).toEqual([]);
  });

  test("a grant for an unknown profile is refused, and a grant whose save fails leaves the held grant unchanged", async () => {
    const file = storeWith(withoutGrants);
    const answers = await opened(
      file,
      Effect.gen(function* () {
        const profiles = yield* Profiles;
        const unknown = tagOf(yield* Effect.result(regranted(granted("ghost"))));
        fs.rmSync(file);
        fs.mkdirSync(path.join(file, "occupied"), { recursive: true });
        const unsaved = tagOf(yield* Effect.result(regranted(granted("work"))));
        return { unknown, unsaved, held: yield* profiles.grant(stdio("work")), files: fs.readdirSync(path.dirname(file), { recursive: true }).map(String).toSorted() };
      }),
    );
    expect(answers).toEqual({ unknown: "InputInvalid", unsaved: "NotSaved", held: closedGrant(stdio("work")), files: ["profiles.json", path.join("profiles.json", "occupied")] });
  });

  test("a new profile and the program it is chosen for are both in the file after one save, when every later save fails", async () => {
    const file = storeWith(withoutGrants);
    const { writeFile } = promises;
    const failing = spyOn(promises, "writeFile").mockImplementation(() => Promise.reject(new Error("no more writes"))).mockImplementationOnce(writeFile);
    try {
      await opened(file, Effect.flatMap(Profiles, (profiles) => Effect.ignore(profiles.open("private", "codex-cli"))));
    } finally {
      failing.mockRestore();
    }
    const reloaded = await opened(file, Effect.flatMap(Profiles, (profiles) => Effect.all({ known: Effect.map(profiles.find("private"), Option.isSome), chosen: profiles.chosenFor("codex-cli") })));
    expect(reloaded).toEqual({ known: true, chosen: "private" });
  });

  test("a save that is interrupted ends before the next one starts, so the file holds the rights in memory", async () => {
    const file = storeWith(withoutGrants);
    const { writeFile } = promises;
    const [reached, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const slow = spyOn(promises, "writeFile").mockImplementationOnce(async (...args) => {
      reached.resolve();
      await release.promise;
      await writeFile(...args);
    });
    try {
      const held = await opened(
        file,
        Effect.gen(function* () {
          const profiles = yield* Profiles;
          const used = yield* Effect.forkChild(profiles.used("work", Option.none()), { startImmediately: true });
          yield* Effect.promise(() => reached.promise);
          const ended = yield* Effect.forkChild(Fiber.interrupt(used), { startImmediately: true });
          const changed = yield* Effect.forkChild(profiles.setGroup("work", true), { startImmediately: true });
          yield* Effect.raceFirst(Fiber.await(changed), Effect.sleep("200 millis"));
          yield* Effect.sync(() => release.resolve());
          yield* Fiber.await(changed);
          yield* Fiber.await(ended);
          yield* Effect.sleep("100 millis");
          return (yield* profiles.all).find(({ id }) => id === "work")?.desktopControl;
        }),
      );
      const saved = (JSON.parse(fs.readFileSync(file, "utf8")) as typeof withoutGrants).profiles.find(({ id }) => id === "work")?.desktopControl;
      expect({ held, saved }).toEqual({ held: true, saved: true });
    } finally {
      slow.mockRestore();
    }
  });

  test("a full disk refuses a change with StorageFull, keeps the held rights at the saved ones without a temporary file, and takes the change once there is room", () =>
    onDisk("full-profiles", async (disk) => {
      const file = path.join(disk.root, "profiles.json");
      const before = JSON.stringify(withoutGrants);
      fs.writeFileSync(file, before);
      const seen = await opened(
        file,
        Effect.gen(function* () {
          const profiles = yield* Profiles;
          const held = Effect.map(profiles.all, (all) => all.find(({ id }) => id === "work")?.desktopControl);
          yield* Effect.sync(() => disk.fill());
          const refused = yield* Effect.flip(profiles.setGroup("work", true));
          const full = { refused, held: yield* held, saved: fs.readFileSync(file, "utf8") === before, files: fs.readdirSync(disk.root) };
          yield* Effect.sync(disk.free);
          yield* profiles.setGroup("work", true);
          return { full, held: yield* held };
        }),
      );
      const after = await opened(file, Effect.flatMap(Profiles, ({ find }) => find("work")));
      expect({ ...seen, after: Option.getOrUndefined(after)?.desktopControl }).toEqual({
        full: { refused: { _tag: "StorageFull", store: "the client profiles", limit: "volume" }, held: false, saved: true, files: ["profiles.json"] },
        held: true,
        after: true,
      });
    }));

  test("the grant stream of a profile emits on a grant change and stays quiet on a change of its label", async () => {
    const file = storeWith(withoutGrants);
    const seen = await opened(
      file,
      Effect.gen(function* () {
        const profiles = yield* Profiles;
        const started = yield* Deferred.make<void>();
        const watching = yield* Effect.forkChild(profiles.grants(stdio("work")).pipe(Stream.tap(() => Deferred.succeed(started, undefined)), Stream.take(2), Stream.runCollect));
        yield* Deferred.await(started);
        yield* profiles.used("work", Option.some("work-assistant"));
        yield* regranted(granted("work"));
        return yield* Fiber.join(watching);
      }),
    );
    expect([...seen]).toEqual([closedGrant(stdio("work")), granted("work")]);
  });
});

describe("the rights in a deleted account", () => {
  const [deleted, left, later] = ["a1", "a2", "a3"].map((account): Resource => ({ kind: "account", account, integration: "site" })) as [Resource, Resource, Resource];
  const entry = (account: string, level: Level, exceptions: ReadonlyArray<string> = []) => ({ kind: "account" as const, account, integration: "site", level, exceptions });
  const all = (defaultLevel: Level) => ({ kind: "allAccounts" as const, defaultLevel });
  const named = { kind: "namedAccounts" as const };
  const grantWith = (selection: Grant["selection"], entries: Grant["entries"]): Grant => ({ ...closedGrant(stdio("default")), selection, entries });
  const blocked = entry("a1", "none");

  test.each([
    ["all accounts and a lower level", all("readWrite"), entry("a1", "read"), [blocked]],
    ["all accounts and a tool that is off", all("readWrite"), entry("a1", "readWrite", ["site_send"]), [blocked]],
    ["all accounts and no access", all("read"), entry("a1", "none", ["site_send"]), [blocked]],
    ["all accounts and the same level", all("read"), entry("a1", "read"), []],
    ["all accounts and a higher level", all("read"), entry("a1", "readWrite"), []],
    ["all accounts at no access", all("none"), entry("a1", "readWrite", ["site_send"]), []],
    ["named accounts", named, entry("a1", "readWrite"), []],
    ["named accounts at no access", named, entry("a1", "none"), []],
  ] as const)("with %s leave at most no access behind, and no account gets more than before", async (_, selection, held, expected) => {
    const grant = grantWith(selection, [held, entry("a2", "read", ["site_send"])]);
    const file = storeWith({ profiles: withoutGrants.profiles.slice(0, 1), grants: [grant] });
    const access = (profiles: Profiles) => profiles.current(stdio("default"));
    const [before, after, again] = await opened(file, Effect.flatMap(Profiles, (profiles) => Effect.all([access(profiles), Effect.andThen(profiles.forget(["a1"]), access(profiles)), Effect.andThen(profiles.forget(["a1"]), access(profiles))])));
    const levels = (of: Grant) => [deleted, left, later].map((account) => ["none", "read", "readWrite"].indexOf(resourceLevel(of, account)));
    const gained = levels(after.grant).filter((level, index) => level > (levels(before.grant)[index] ?? 0));
    expect({ after: after.grant, gained, numbers: [after.generation, again.generation], same: again.grant === after.grant, restarted: await opened(file, Effect.flatMap(Profiles, (profiles) => profiles.grant(stdio("default")))) }).toEqual({
      after: grantWith(selection, [...expected, entry("a2", "read", ["site_send"])]),
      gained: [],
      numbers: [before.generation, before.generation],
      same: true,
      restarted: after.grant,
    });
  });

  test("of an assistant with that account alone stay named and empty, so an account that is added later is closed", async () => {
    const file = storeWith({ profiles: withoutGrants.profiles.slice(0, 1), grants: [grantWith(named, [entry("a1", "readWrite")])] });
    const grant = await opened(file, Effect.flatMap(Profiles, (profiles) => Effect.andThen(profiles.forget(["a1"]), profiles.grant(stdio("default")))));
    expect({ grant, later: resourceLevel(grant, later) }).toEqual({ grant: grantWith(named, []), later: "none" });
  });

  test("stay closed when a later Save opens all accounts, and that Save names the deleted account with no access alone", async () => {
    const file = storeWith({ profiles: withoutGrants.profiles.slice(0, 1), grants: [grantWith(all("read"), [])] });
    const inventory = Effect.succeed({ resources: [left], tools: [], unseen: [], absent: [deleted], uninstalled: [], erased: ["a1"] });
    const saved = await opened(
      file,
      Effect.gen(function* () {
        const profiles = yield* Profiles;
        const { revision } = yield* profiles.access(stdio("default"));
        return (yield* profiles.save({ grant: grantWith(all("readWrite"), []), expectedRevision: revision, edit: noEdit }, inventory)).grant.entries;
      }),
    );
    expect(saved).toEqual([blocked, entry("a2", "read")]);
  });

  test("stay as they are while the file cannot be saved, and go with the next try", async () => {
    const grant = grantWith(named, [entry("a1", "readWrite")]);
    const file = storeWith({ profiles: withoutGrants.profiles.slice(0, 1), grants: [grant] });
    const seen = await opened(
      file,
      Effect.gen(function* () {
        const profiles = yield* Profiles;
        const refusal = spyOn(promises, "rename").mockRejectedValue(new Error("no more renames"));
        const first = yield* Effect.result(profiles.forget(["a1"])).pipe(Effect.ensuring(Effect.sync(() => refusal.mockRestore())));
        return [tagOf(first), yield* profiles.grant(stdio("default")), tagOf(yield* Effect.result(profiles.forget(["a1"]))), yield* profiles.grant(stdio("default"))];
      }),
    );
    expect(seen).toEqual(["NotSaved", grant, "saved", grantWith(named, [])]);
  });
});

describe("the number of a grant", () => {
  const work = stdio("work");
  const desktop: Principal = { entry: "desktop" };
  const [wide, narrow] = [granted("work"), { ...granted("work"), selection: { kind: "allAccounts", defaultLevel: "read" } } satisfies Grant];
  const twoGrants = { profiles: withoutGrants.profiles, grants: [granted("default"), wide, { ...wide, principal: desktop }] };
  const shut = { ...twoGrants, profiles: [{ id: "default", desktopControl: true }, { id: "work", desktopControl: true, disconnected: true }], chosen: { "claude-code": "work" }, connected: { "claude-code": [] } };
  const refused = Effect.fail<CatalogError>({ _tag: "NameInUse" });
  const nowIn = ({ clock }: Moving) => clock.currentTimeMillisUnsafe();

  const at = <A, E>(file: string, time: Moving, use: (profiles: Profiles) => Effect.Effect<A, E>) =>
    Effect.runPromise(Effect.flatMap(Profiles, use).pipe(Effect.provide(layerProfiles(file).pipe(Layer.provide(accountsOf([])))), Effect.provideService(Clock.Clock, time.clock)));

  const ofWork = (profiles: Profiles): Effect.Effect<{ readonly grant: Grant; readonly generation: number | undefined }> => profiles.current(work);
  const numbersIn = (profiles: Profiles): Effect.Effect<ReadonlyArray<number | undefined>> => Effect.forEach([stdio("default"), work, desktop], (principal) => Effect.map(profiles.current(principal), ({ generation }) => generation));
  const ending = { program: "claude-code", entries: { "claude-code": ["work"] }, withOthers: false };
  const attempt = <A, E>(profiles: Profiles, use: (ready: Effect.Effect<void, CatalogError>) => Effect.Effect<A, E>) => Effect.flatMap(profiles.trying("work", "claude-code"), (trial) => Effect.result(trial(use, () => true)));
  const numbersOf = (file: string): object => {
    const { grantCounter, grantGenerations } = JSON.parse(fs.readFileSync(file, "utf8")) as { readonly grantCounter?: number; readonly grantGenerations?: object };
    return { grantCounter, grantGenerations };
  };

  test("rises with each change there, back and there again, also over a restart, and with a clock that is set back", async () => {
    const [file, time] = [storeWith(twoGrants), moving()];
    const start = nowIn(time);
    const first = await at(file, time, (profiles) => Effect.all([ofWork(profiles), Effect.andThen(regranted(narrow), ofWork(profiles)), Effect.andThen(regranted(wide), ofWork(profiles))]));
    time.later(-3_600_000);
    const second = await at(file, time, (profiles) =>
      Effect.gen(function* () {
        const before = yield* ofWork(profiles);
        time.later(-3_600_000);
        yield* regranted(narrow);
        return [before, yield* ofWork(profiles)];
      }),
    );
    expect([...first, ...second].map(({ grant, generation }) => [grant, generation])).toEqual([[wide, start], [narrow, start + 1], [wide, start + 2], [wide, start + 2], [narrow, start + 3]]);
  });

  test("rises when a profile is disconnected and when it is connected again, although its saved grant stays", async () => {
    const [file, time] = [storeWith(twoGrants), moving()];
    const start = nowIn(time);
    const seen = await at(file, time, (profiles) => Effect.all([ofWork(profiles), Effect.andThen(profiles.disconnect(ending, () => gone), ofWork(profiles)), Effect.andThen(profiles.open("work", "claude-code"), ofWork(profiles))]));
    expect({ seen, restarted: await at(file, time, ofWork) }).toEqual({
      seen: [{ grant: wide, generation: start }, { grant: closedGrant(work), generation: start + 1 }, { grant: wide, generation: start + 2 }],
      restarted: { grant: wide, generation: start + 2 },
    });
  });

  test.each([["is saved", false], ["cannot be saved", true]])("rises again when a connect fails and its way back %s, and an engine that stops during the connect gives no number of the open grant", async (_, unwritable) => {
    const [file, time] = [storeWith(shut), moving()];
    const start = nowIn(time);
    let refusal: { readonly mockRestore: () => void } | undefined;
    const seen = await at(file, time, (profiles) =>
      Effect.gen(function* () {
        const before = yield* ofWork(profiles);
        const during: Array<unknown> = [];
        yield* attempt(profiles, (ready) =>
          Effect.gen(function* () {
            yield* ready;
            during.push(yield* ofWork(profiles), yield* Effect.promise(() => at(file, time, ofWork)));
            if (unwritable) refusal = spyOn(promises, "rename").mockRejectedValue(new Error("no more renames"));
            return yield* refused;
          }),
        ).pipe(Effect.ensuring(Effect.sync(() => refusal?.mockRestore())));
        return { before, during, after: yield* ofWork(profiles) };
      }),
    );
    const back = { grant: closedGrant(work), generation: start + 2 };
    expect({ ...seen, restarted: await at(file, time, ofWork) }).toEqual({ before: { grant: closedGrant(work), generation: start }, during: [{ grant: wide, generation: start + 1 }, back], after: back, restarted: back });
  });

  test("stays through a use with a label, an answer and desktop control on and off, in the engine and in the file", async () => {
    const [file, time] = [storeWith(twoGrants), moving()];
    await at(file, time, () => regranted(narrow));
    const before = numbersOf(file);
    const seen = await at(file, time, (profiles) =>
      Effect.gen(function* () {
        const numbers = [yield* numbersIn(profiles)];
        const steps: ReadonlyArray<Effect.Effect<unknown, CatalogError>> = [profiles.used("work", Option.some("Claude")), profiles.answered("work"), profiles.setGroup("work", true), profiles.setGroup("work", false)];
        for (const step of steps) {
          yield* step;
          numbers.push(yield* numbersIn(profiles));
        }
        return numbers;
      }),
    );
    expect({ seen, file: numbersOf(file) }).toEqual({ seen: seen.map(() => [nowIn(time), nowIn(time) + 1, nowIn(time)]), file: before });
  });

  test("changes for the profile whose grant changes alone", async () => {
    const [file, time] = [storeWith(twoGrants), moving()];
    const start = nowIn(time);
    expect(await at(file, time, (profiles) => Effect.all([numbersIn(profiles), Effect.andThen(regranted(narrow), numbersIn(profiles)), Effect.andThen(regranted({ ...narrow, principal: desktop }), numbersIn(profiles))]))).toEqual([
      [start, start, start],
      [start, start + 1, start],
      [start, start + 1, start + 2],
    ]);
  });

  test("stays with the grant when the save fails, and the next change that is saved takes the next number", async () => {
    const [file, time] = [storeWith(twoGrants), moving()];
    const start = nowIn(time);
    await at(file, time, () => regranted(narrow));
    const before = fs.readFileSync(file, "utf8");
    const seen = await at(file, time, (profiles) =>
      Effect.gen(function* () {
        const refusal = spyOn(promises, "rename").mockRejectedValue(new Error("no more renames"));
        const answer = tagOf(yield* Effect.result(regranted(wide)).pipe(Effect.ensuring(Effect.sync(() => refusal.mockRestore()))));
        const failed = { answer, held: yield* ofWork(profiles), file: fs.readFileSync(file, "utf8") === before };
        yield* regranted(wide);
        return { failed, next: yield* ofWork(profiles) };
      }),
    );
    expect({ ...seen, file: numbersOf(file) }).toEqual({
      failed: { answer: "NotSaved", held: { grant: narrow, generation: start + 1 }, file: true },
      next: { grant: wide, generation: start + 2 },
      file: { grantCounter: start + 2, grantGenerations: { desktop: start, "stdio:default": start, "stdio:work": start + 2 } },
    });
  });

  test("of a new profile that a failed connect removed stays below the one that the profile gets when it comes again", async () => {
    const [file, time] = [storeWith({ profiles: [{ id: "default", desktopControl: true }] }), moving()];
    const start = nowIn(time);
    const seen = await at(file, time, (profiles) =>
      Effect.gen(function* () {
        let during: unknown;
        yield* attempt(profiles, (ready) => Effect.andThen(ready, Effect.andThen(Effect.tap(ofWork(profiles), (held) => Effect.sync(() => void (during = held.generation))), refused)));
        const removed = yield* ofWork(profiles);
        yield* profiles.open("work", "claude-code");
        return { during, removed, again: (yield* ofWork(profiles)).generation };
      }),
    );
    expect(seen).toEqual({ during: start + 1, removed: { grant: closedGrant(work), generation: undefined }, again: start + 3 });
  });

  test.each<readonly [string, (file: string) => void, boolean]>([
    ["is of today", (file) => fs.writeFileSync(file, JSON.stringify(twoGrants)), true],
    ["cannot be read", (file) => fs.writeFileSync(file, "{ not json"), false],
    ["was saved by an older version", (file) => {
      const { grantCounter: _counter, grantGenerations: _generations, ...older } = JSON.parse(fs.readFileSync(file, "utf8"));
      fs.writeFileSync(file, JSON.stringify(older));
    }, true],
  ])("starts above every earlier one in a profile file that %s", async (_, replaced, isRead) => {
    const [file, time] = [storeWith(twoGrants), moving()];
    const given = await at(file, time, (profiles) => Effect.andThen(Effect.andThen(regranted(narrow), regranted(wide)), numbersIn(profiles)));
    replaced(file);
    time.later(60_000);
    const start = nowIn(time);
    const seen = await at(file, time, (profiles) => Effect.all({ numbers: numbersIn(profiles), held: profiles.grant(work), next: Effect.andThen(regranted({ ...narrow, principal: stdio("default") }), Effect.map(numbersIn(profiles), ([first]) => first)) }));
    const numbers = isRead ? [start, start, start] : [start, undefined, undefined];
    expect({ seen, isAbove: given.every((earlier) => earlier !== undefined && earlier < start) }).toEqual({ seen: { numbers, held: isRead ? wide : closedGrant(work), next: start + 1 }, isAbove: true });
  });
});

const account = (id: string): Resource => ({ kind: "account", account: id, integration: "site" });

const connection = (id: string): Resource => ({ kind: "connection", connection: id, integration: "site" });

const site = (name: string, effect: CurrentTool["effect"]): CurrentTool => ({ name, effect, integration: "site" });

const catalog = [site("list_messages", "read"), site("send_message", "write"), site("whoami", "read")];

const decided = (grant: Grant, held: ReadonlyArray<Resource>, tool: string, on: string, tools: ReadonlyArray<CurrentTool> = catalog) =>
  Result.match(checkGrant(grant, held, tools, { tool, account: on }), { onFailure: (refusal) => refusal._tag, onSuccess: () => "allowed" });

const listedOn = (grant: Grant, held: ReadonlyArray<Resource>, tools: ReadonlyArray<CurrentTool> = catalog) => listed(grant, held, tools).map(({ name }) => name);

const legacy = (selection: Grant["selection"], tools: object, entries: ReadonlyArray<object>) => ({ principal: { entry: "stdio", profile: "default" }, selection, tools, entries });

const defaultGrant = Effect.flatMap(Profiles, (profiles) => profiles.grant(stdio("default")));

describe("a profiles file that cannot be read", () => {
  const whole = JSON.stringify({ ...withoutGrants, grants: [granted("default"), granted("work")] });
  const cut = `${whole.slice(0, whole.length / 2)}\u00ff\u00fe`;
  const newer = JSON.stringify({ ...withoutGrants, grants: [granted("work"), { ...granted("work"), principal: { entry: "later", name: "work" } }] });
  const mode = process.platform === "win32" ? undefined : 0o640;

  const bytesIn = (file: string) => fs.readFileSync(file, "latin1");

  const storeOf = (bytes: string) => {
    const file = storeWith("");
    fs.writeFileSync(file, bytes, "latin1");
    if (mode !== undefined) fs.chmodSync(file, mode);
    return file;
  };

  const besides = (file: string) => {
    const folder = path.dirname(file);
    return fs.readdirSync(folder).filter((name) => name !== path.basename(file)).map((name) => path.join(folder, name));
  };

  const seenIn = (copy: string) => ({ bytes: bytesIn(copy), mode: mode === undefined ? undefined : fs.statSync(copy).mode & 0o777, file: fs.statSync(copy).ino });

  const started = async <A, E>(file: string, use: (profiles: Profiles) => Effect.Effect<A, E>) => {
    const lines: Array<string> = [];
    const logger = Logger.layer([Logger.make(({ message }) => void lines.push(String(message)))]);
    const value = await Effect.runPromise(Effect.flatMap(Profiles, use).pipe(Effect.provide(layerProfiles(file).pipe(Layer.provide(accountsOf([])), Layer.provideMerge(logger)))));
    return { value, lines };
  };

  const group = (on: boolean) => (profiles: Profiles) => Effect.map(Effect.result(profiles.setGroup("default", on)), Result.match({ onFailure: (error): object | "saved" => error, onSuccess: () => "saved" as const }));

  test.each([["cut in the middle", cut], ["with a grant of a later version", newer]])("%s is copied with its bytes and its mode by the first change, and a later change and a later start leave the copy alone", async (_, bytes) => {
    const file = storeOf(bytes);
    const first = await started(file, (profiles) =>
      Effect.gen(function* () {
        const held = yield* profiles.grant(stdio("default"));
        const before = besides(file);
        yield* profiles.setGroup("default", true);
        const [copy = ""] = besides(file);
        const kept = seenIn(copy);
        yield* profiles.setGroup("default", false);
        return { held, before, copy, kept, after: seenIn(copy) };
      }),
    );
    const { copy, kept, ...rest } = first.value;
    const second = await started(file, group(true));
    expect({ ...rest, second, copies: besides(file), last: seenIn(copy) }).toEqual({ held: closedGrant(stdio("default")), before: [], after: kept, second: { value: "saved", lines: [] }, copies: [copy], last: kept });
    expect({ bytes: kept.bytes, mode: kept.mode }).toEqual({ bytes, mode });
    expect(first.lines.map((line) => [line.includes(file), line.includes(copy), /\n|a1|site_message_send|first-assistant/u.test(line.replaceAll(copy, "").replaceAll(file, ""))])).toEqual([[true, true, false]]);
  });

  test.each<readonly [string, (profiles: Profiles) => Effect.Effect<unknown, unknown>]>([
    ["an opened profile", ({ open }) => open("work", "claude-code")],
    ["a connect", ({ trying }) => Effect.flatMap(trying("work", "claude-code"), (trial) => trial((ready) => ready, () => true))],
    ["a connect that fails", ({ trying }) => Effect.flatMap(trying("work", "claude-code"), (trial) => trial((ready) => ready, () => false))],
    ["a disconnect", ({ disconnect }) => disconnect({ program: "default", entries: {}, withOthers: false }, () => gone)],
    ["a switch", ({ setGroup }) => setGroup("default", true)],
    ["a grant", () => regranted(granted("default"))],
    ["a time of use", ({ used }) => used("default", Option.none())],
  ])("is copied by %s", async (_, change) => {
    const file = storeOf(cut);
    await started(file, change);
    expect({ copies: besides(file).map(bytesIn), replaced: bytesIn(file) !== cut }).toEqual({ copies: [cut], replaced: true });
  });

  test("gets a copy of its own for each content", async () => {
    const file = storeOf(cut);
    await started(file, group(true));
    fs.writeFileSync(file, newer, "latin1");
    await started(file, group(true));
    fs.writeFileSync(file, cut, "latin1");
    await started(file, group(true));
    expect(besides(file).map(bytesIn).toSorted()).toEqual([cut, newer].toSorted());
  });

  test.each([["before", false], ["after", true]])("leaves one copy and no other file after a crash %s the copy got its name", async (_, named) => {
    const file = storeOf(cut);
    const spies = [spyOn(promises, "rm").mockResolvedValue(undefined), ...(named ? [] : [spyOn(promises, "link").mockRejectedValue(new Error("crashed"))])];
    try {
      await started(file, group(true));
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    const left = besides(file);
    if (!named) for (const half of left) {
      fs.truncateSync(half, 10);
      fs.chmodSync(half, 0o400);
    }
    fs.writeFileSync(file, cut, "latin1");
    const { value } = await started(file, group(true));
    expect({ left: left.length, value, copies: besides(file).map((copy) => ({ bytes: bytesIn(copy), mode: seenIn(copy).mode })) }).toEqual({ left: named ? 2 : 1, value: "saved", copies: [{ bytes: cut, mode }] });
  });

  test("stays as it is while another file has the name of its copy, and that file stays too", async () => {
    const file = storeOf(cut);
    await started(file, group(true));
    const [copy = ""] = besides(file);
    fs.writeFileSync(copy, "edited");
    fs.writeFileSync(file, cut, "latin1");
    const { value } = await started(file, (profiles) =>
      Effect.gen(function* () {
        const refused = yield* group(true)(profiles);
        const during = { file: bytesIn(file), copies: besides(file).map(bytesIn) };
        fs.renameSync(copy, path.join(scratch("moved"), "copy"));
        return { refused, during, then: yield* group(true)(profiles) };
      }),
    );
    expect({ ...value, copies: besides(file).map(bytesIn) }).toEqual({ refused: { _tag: "NotSaved" }, during: { file: cut, copies: ["edited"] }, then: "saved", copies: [cut] });
  });

  test("stays as it is on a full disk with StorageFull, and a change with room copies it", () =>
    onDisk("full-copy", async (disk) => {
      const file = path.join(disk.root, "profiles.json");
      fs.writeFileSync(file, cut, "latin1");
      const { value } = await started(file, (profiles) =>
        Effect.gen(function* () {
          yield* Effect.sync(() => disk.fill());
          const refused = yield* group(true)(profiles);
          const during = { file: bytesIn(file), files: fs.readdirSync(disk.root), held: Option.getOrUndefined(yield* profiles.find("default"))?.desktopControl };
          yield* Effect.sync(disk.free);
          return { refused, during, then: yield* group(true)(profiles) };
        }),
      );
      expect({ ...value, copies: besides(file).map(bytesIn) }).toEqual({
        refused: { _tag: "StorageFull", store: "the client profiles", limit: "volume" },
        during: { file: cut, files: ["profiles.json"], held: false },
        then: "saved",
        copies: [cut],
      });
    }));

  test.skipIf(process.platform === "win32")("stays as it is without the right to read it, and a change with that right copies it", async () => {
    const file = storeOf(cut);
    fs.chmodSync(file, 0o200);
    const { value, lines } = await started(file, (profiles) =>
      Effect.gen(function* () {
        const refused = yield* group(true)(profiles);
        const during = { size: fs.statSync(file).size, copies: besides(file) };
        fs.chmodSync(file, 0o600);
        return { refused, during, then: yield* group(true)(profiles) };
      }),
    );
    expect({ ...value, copies: besides(file).map(bytesIn), lines: lines.length }).toEqual({ refused: { _tag: "NotSaved" }, during: { size: cut.length, copies: [] }, then: "saved", copies: [cut], lines: 1 });
  });

  test("makes no copy where the file is readable, is absent or was taken away since the start", async () => {
    const readable = storeWith(withoutGrants);
    const absent = path.join(scratch("profiles"), "profiles.json");
    const taken = storeOf(cut);
    const seen = [
      await started(readable, group(false)),
      await started(absent, group(false)),
      await started(taken, (profiles) => Effect.andThen(Effect.sync(() => fs.rmSync(taken)), group(true)(profiles))),
    ];
    expect(seen.map(({ value, lines }) => [value, lines.length])).toEqual([["saved", 0], ["saved", 0], ["saved", 1]]);
    expect([readable, absent, taken].map(besides)).toEqual([[], [], []]);
  });
});

describe("the starting grant of a client profile", () => {
  test("a fresh store holds all accounts at Read and write before the first account, gives that account Read and write, and keeps a saved reduction after reopening", async () => {
    const file = path.join(scratch("fresh-profiles"), "profiles.json");
    const reduced: Grant = { ...freshGrant(stdio("default")), selection: { kind: "allAccounts", defaultLevel: "read" } };
    const fresh = await opened(
      file,
      Effect.gen(function* () {
        const grant = yield* defaultGrant;
        const first = [decided(grant, [account("a1")], "send_message", "a1"), decided(grant, [account("a1")], "list_messages", "a1")];
        yield* regranted(reduced);
        return { selection: grant.selection, newTools: grant.newTools, entries: grant.entries, first };
      }),
    );
    const reopened = await opened(file, defaultGrant, [account("a1")]);
    expect({ fresh, reopened: [reopened.selection, decided(reopened, [account("a1")], "send_message", "a1")] }).toEqual({
      fresh: { selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", entries: [], first: ["allowed", "allowed"] },
      reopened: [{ kind: "allAccounts", defaultLevel: "read" }, "GrantDenied"],
    });
  });

  test("a default profile stored without a grant and a default profile added to a store that lacks one still cannot send", async () => {
    const used = await opened(storeWith(withoutGrants), defaultGrant, [account("a1")]);
    const appended = await opened(storeWith({ profiles: [{ id: "work", desktopControl: true }] }), defaultGrant, [account("a1")]);
    expect({ used: decided(used, [account("a1")], "send_message", "a1"), appended: decided(appended, [account("a1")], "send_message", "a1") }).toEqual({ used: "Unlisted", appended: "Unlisted" });
  });
});

describe("the migration of a stored tool selection", () => {
  test("turns named tools into new tools off with those names known, so a tool the recipe adds later stays unlisted", async () => {
    const file = storeWith({ profiles: [{ id: "default", desktopControl: true }], grants: [legacy({ kind: "allAccounts", defaultLevel: "readWrite" }, { kind: "named", names: ["list_messages"] }, [])] });
    const grant = await opened(file, defaultGrant, [account("a1")]);
    const later = [...catalog, site("star_message", "write")];
    expect({ rules: [grant.newTools, grant.known], listed: listedOn(grant, [account("a1"), account("a2")], later), call: decided(grant, [account("a1")], "send_message", "a1", later) }).toEqual({
      rules: ["off", ["list_messages"]],
      listed: ["list_messages"],
      call: "Unlisted",
    });
  });

  test("gives each current account of an all accounts grant its own entry without the excluded tool, keeps it after reopening, and leaves a later account without it", async () => {
    const file = storeWith({ profiles: [{ id: "default", desktopControl: true }], grants: [legacy({ kind: "allAccounts", defaultLevel: "readWrite" }, { kind: "allExcept", names: ["whoami"] }, [])] });
    await opened(file, defaultGrant, [account("a1")]);
    const stored = JSON.parse(fs.readFileSync(file, "utf8")) as { readonly grants: ReadonlyArray<Record<string, unknown>> };
    const held = [account("a1"), account("a2")];
    const grant = await opened(file, defaultGrant, held);
    expect({
      stored: stored.grants.map((each) => [each["tools"], each["newTools"]]),
      existing: ["list_messages", "send_message", "whoami"].map((tool) => decided(grant, held, tool, "a1")),
      later: ["list_messages", "whoami"].map((tool) => decided(grant, held, tool, "a2")),
      listed: listedOn(grant, held),
    }).toEqual({
      stored: [[undefined, "level"]],
      existing: ["allowed", "allowed", "Unlisted"],
      later: ["GrantDenied", "Unlisted"],
      listed: ["list_messages", "send_message"],
    });
  });

  test("adds the excluded tool to the exceptions of a named grant and gives an enrolled account outside it no entry", async () => {
    const onA = { kind: "account", account: "a", integration: "site", level: "readWrite", exceptions: ["send_message"] };
    const file = storeWith({ profiles: [{ id: "default", desktopControl: true }], grants: [legacy({ kind: "namedAccounts" }, { kind: "allExcept", names: ["whoami"] }, [onA])] });
    const held = [account("a"), account("b")];
    const grant = await opened(file, defaultGrant, held);
    expect({
      entries: grant.entries.map((entry) => [entry.kind === "account" ? entry.account : entry.connection, entry.exceptions]),
      listed: listedOn(grant, held),
      a: decided(grant, held, "list_messages", "a"),
      b: decided(grant, held, "list_messages", "b"),
    }).toEqual({
      entries: [["a", ["send_message", "whoami"]]],
      listed: ["list_messages"],
      a: "allowed",
      b: "GrantDenied",
    });
  });

  test("keeps the excluded tool off on an explicit connection entry, and a listener on the grant sees the same list", async () => {
    const onC1 = { kind: "connection", connection: "c1", integration: "site", level: "readWrite", exceptions: [] };
    const file = storeWith({ profiles: [{ id: "default", desktopControl: true }], grants: [legacy({ kind: "allAccounts", defaultLevel: "read" }, { kind: "allExcept", names: ["whoami"] }, [onC1])] });
    const held = [account("a1"), connection("c1")];
    const { grant, heard } = await opened(
      file,
      Effect.gen(function* () {
        const profiles = yield* Profiles;
        const heard = yield* profiles.grants(stdio("default")).pipe(Stream.take(1), Stream.runCollect);
        return { grant: yield* profiles.grant(stdio("default")), heard: [...heard] };
      }),
      held,
    );
    expect({
      connection: ["whoami", "send_message"].map((tool) => decided(grant, held, tool, "c1")),
      listener: heard.map((each) => listedOn(each, held)),
      onConnectionAlone: listedOn(grant, [connection("c1")]),
    }).toEqual({
      connection: ["Unlisted", "allowed"],
      listener: [["list_messages", "send_message"]],
      onConnectionAlone: ["list_messages", "send_message"],
    });
  });
});

describe("a stored grant with two entries for one account or connection", () => {
  const onAccount = { ...account("a1"), level: "readWrite", exceptions: ["send_message"] } as const;
  const onOtherSite = { ...onAccount, integration: "other" } as const;
  const onConnection = { ...connection("a1"), level: "read", exceptions: [] } as const;
  const entries = [onAccount, { ...onAccount, level: "none", exceptions: ["whoami"] }, onOtherSite, onConnection, { ...onConnection, level: "readWrite", exceptions: ["list_messages"] }] as const;
  const current: Grant = { ...freshGrant(stdio("default")), entries };
  const storedAs = (grant: object) => storeWith({ profiles: [{ id: "default", desktopControl: true }], grants: [grant] });
  const answersOf = (grant: Grant) => [account("a1"), connection("a1")].map((held) => catalog.map(({ name }) => decided(grant, [held], name, "a1")));

  test("loads with the first entry of each, answers every action as before and leaves the file as it is", async () => {
    const file = storedAs(current);
    const before = fs.readFileSync(file, "utf8");
    const grant = await opened(file, defaultGrant);
    expect({ entries: grant.entries, answers: answersOf(grant), file: fs.readFileSync(file, "utf8") }).toEqual({ entries: [onAccount, onOtherSite, onConnection], answers: answersOf(current), file: before });
    expect(answersOf(current)).toEqual([
      ["allowed", "Unlisted", "allowed"],
      ["allowed", "GrantDenied", "allowed"],
    ]);
  });

  test("loads with the first entry of each from a store of the previous release", async () => {
    const grant = await opened(storedAs(legacy(current.selection, { kind: "all" }, entries)), defaultGrant);
    expect(grant).toEqual({ ...current, entries: [onAccount, onOtherSite, onConnection] });
  });

  test("takes the next Save of the grant it loads, and the file then holds one entry for each", async () => {
    const file = storedAs(current);
    await opened(
      file,
      Effect.gen(function* () {
        const profiles = yield* Profiles;
        const { grant, revision } = yield* profiles.access(stdio("default"));
        yield* profiles.save({ grant: { ...grant, selection: { kind: "allAccounts", defaultLevel: "read" } }, expectedRevision: revision, edit: noEdit }, Effect.succeed({ resources: [], tools: [], unseen: [], absent: [], uninstalled: [], erased: [] }));
      }),
    );
    const [written] = (JSON.parse(fs.readFileSync(file, "utf8")) as { readonly grants: readonly Grant[] }).grants;
    expect(written?.entries).toEqual([onAccount, onOtherSite, onConnection]);
  });
});
