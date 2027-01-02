import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { isListedAttempt } from "@ownmcp.dev/contracts/device-activity";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { Grant, GrantSave, Level, Principal as GrantPrincipal, Registration } from "@ownmcp.dev/contracts/grant";
import { authorize, type CurrentTool, profileOf, registrationOf, type Resource, scopeOf } from "@ownmcp.dev/core/grant";
import { Context, DateTime, Deferred, Effect, Exit, Fiber, Layer, Option, Result, Scope, Stream } from "effect";
import { type Client, connected } from "../actions-client.ts";
import { accountsOf, layerNoPlatform } from "../admission-seams.ts";
import { noEdit, regranted } from "../grants.ts";
import { type CommitFailure, enrolmentOf, type FixtureOptions, fixtureRecipe, integration, scriptedLease, sourceWith } from "../platform-engine.ts";
import { scratch } from "../harness.ts";
import { joinedIn } from "../registered-accounts.ts";
import { budgetOf, writeOf } from "../../../../packages/core/test/journal-store.ts";
import { absentShell, standInRegistry } from "../stand-in-registry.ts";
import { AccountRegistry, Installed, type Known, toolsOf } from "../../src/accounts.ts";
import { recipeProvider } from "../../src/offered.ts";
import { layerActionsFor } from "../../src/actions.ts";
import { installationIn } from "../../src/clients/installation.ts";
import { platformOf } from "../../src/engine.ts";
import { Accounts, PlatformTools } from "../../src/admission.ts";
import { DeviceActivity } from "../../src/device-activity.ts";
import { makeGrantAuthority } from "../../src/grant-generation.ts";
import { DeviceJournal, DeviceStores } from "../../src/platform.ts";
import { fencedFor } from "../../src/policy.ts";
import { type ActionCaller, actingAs, type Caller, closedGrant, desktop, freshGrant, owner, Principal, Profiles, stdio, tailscale } from "../../src/profiles.ts";
import { type RegistrationEntry, Registrations } from "../../src/registrations.ts";
import { authorizedAmong } from "../../src/settings-actions.ts";
import { ShellControl } from "../../src/supervised.ts";
import { IssuerStore } from "../../src/tailscale-route/issuer/issuer.ts";
import { closeRoutes, onEnd, registrations, until, within } from "./harness.ts";
import { accessOf, binding, issuedBy, issuerAt, moving, nameOf, refreshOf, secrets } from "./issuer.ts";
import { breakable } from "./served.ts";

afterEach(closeRoutes);

const account: Resource = { kind: "account", account: "a", integration: "site" };

const other: Resource = { kind: "account", account: "b", integration: "site" };

const tools: ReadonlyArray<CurrentTool> = [{ name: "site_send", effect: "write", integration: "site" }];

const inventory = Effect.succeed({ resources: [account, other], tools, unseen: [], absent: [], uninstalled: [], erased: [] });

const platform = Layer.mergeAll(accountsOf([account, other]), Layer.succeed(PlatformTools)({ current: Effect.succeed(tools) }));

const eventually = async <A>(read: () => Promise<A>, expected: unknown) => {
  for (const deadline = Date.now() + 5000; Date.now() < deadline && !Bun.deepEquals(await read(), expected); await Bun.sleep(5));
  expect<unknown>(await read()).toEqual(expected);
};

const callerOf = (name: "A" | "B") => ({ _tag: "Registration", ...registrations[name] }) as const;

const engineAt = async (options: FixtureOptions = {}, { root = scratch("issuer"), app = absentShell, signsIn = true }: { readonly root?: string; readonly app?: ShellControl; readonly signsIn?: boolean } = {}) => {
  const file = path.join(root, "profiles.json");
  fs.writeFileSync(file, JSON.stringify({ profiles: [{ id: "default", desktopControl: true }], grants: [freshGrant(stdio("default"))] }));
  const { lease } = scriptedLease(() => Effect.die(new Error("No test here reaches a site.")));
  const { promise, resolve } = Promise.withResolvers<Context.Context<Layer.Success<ReturnType<typeof platformOf>>>>();
  const store = await issuerAt(root, options, moving(), (place) =>
    Effect.gen(function* () {
      const engine = yield* Effect.orDie(Layer.build(platformOf(place, installationIn(root), enrolmentOf(sourceWith([]), lease), () => Effect.void)).pipe(Effect.provideService(ShellControl, app)));
      resolve(Context.merge(engine, yield* Layer.build(platform)));
      return Context.get(engine, IssuerStore);
    }),
  );
  const context = await promise;
  const within = <A, E>(effect: Effect.Effect<A, E, Accounts | PlatformTools>) => Effect.runPromise(Effect.provideContext(effect, context));
  await (signsIn ? store.open("A") : store.open());
  const held = Context.get(context, Registrations);
  const writes = (caller: Caller, use: Effect.Effect<void> = Effect.void) =>
    within(
      Effect.flatMap(fencedFor(caller), (fenced) =>
        Effect.result(fenced((current) => Effect.andThen(use, Effect.map(Effect.fromResult(authorize(current, { tool: "site_send", account: "a" })), () => "allowed" as const)))),
      ),
    ).then(Result.match({ onFailure: ({ _tag }) => _tag, onSuccess: (answer) => answer }));
  const handoff = async (caller: Caller) => {
    const [reached, released] = [Deferred.makeUnsafe<void>(), Deferred.makeUnsafe<void>()];
    const answer = writes(caller, Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(released)));
    await Effect.runPromise(Deferred.await(reached));
    return { answer, release: () => void Deferred.doneUnsafe(released, Exit.void) };
  };
  const levelled = (level: Level, fields: Partial<Grant> = {}): Grant => ({ ...freshGrant(tailscale(registrations.A)), selection: { kind: "allAccounts", defaultLevel: level }, ...fields });
  const saveOf = (grant: Grant, expectedRevision: string): GrantSave => ({ grant, expectedRevision, edit: noEdit });
  const save = async (grant: Grant) => {
    const { revision } = await store.run(held.access(registrations.A));
    return store.run(Effect.result(held.save(registrations.A, saveOf(grant, revision), inventory)));
  };
  return { ...store, root, file, context, held, writes, handoff, levelled, saveOf, save };
};

describe("a change of the rights beside a call that is handed off", () => {
  test("a change to no access waits for the handoff, and the next call is refused", async () => {
    const { handoff, levelled, save, writes } = await engineAt();
    const { answer, release } = await handoff(callerOf("A"));
    let isSaved = false;
    const entries = [account, other].map(({ integration }, index) => ({ kind: "account" as const, account: index === 0 ? "a" : "b", integration, level: "none" as const, exceptions: [] }));
    const saving = save(levelled("none", { entries })).then((saved) => {
      isSaved = true;
      return saved;
    });
    await Bun.sleep(100);
    const during = isSaved;
    release();
    expect({ during, held: await within(answer), saved: Result.isSuccess(await within(saving)), next: await within(writes(callerOf("A"))) }).toEqual({ during: false, held: "allowed", saved: true, next: "GrantDenied" });
  });

  test("a rotation and each switch commit without a wait", async () => {
    const { handoff, rotated, passes, held, run } = await engineAt();
    const { answer, release } = await handoff(callerOf("A"));
    expect({ rotation: (await within(rotated("A")))._tag, passes: await passes(accessOf("A", 1)), recording: (await within(run(held.setRecording(registrations.A, true)))).recording }).toEqual({ rotation: "Rotated", passes: true, recording: true });
    release();
    expect(await within(answer)).toBe("allowed");
  });

  test("a new sign-in over a living family commits without a wait", async () => {
    const { handoff, issuer, run, exchange, entry, passes } = await engineAt();
    const family = (await entry(registrations.A))?.family;
    const { answer, release } = await handoff(callerOf("A"));
    const next = await within(run(issuer.start(exchange("A", { ...secrets("A", 1), family, code: "secret-code-next" }))));
    expect({ next: next._tag, passes: [await passes(accessOf("A")), await passes(accessOf("A", 1))] }).toEqual({ next: "Started", passes: [false, true] });
    release();
    expect(await within(answer)).toBe("allowed");
  });

  test("a removal commits at once, its token is no longer current, and a call of stdio goes through without a wait", async () => {
    const { handoff, issuer, run, held, passes, writes, ends } = await engineAt();
    const heard = await ends();
    const bearer = Option.getOrThrow(await run(issuer.verify(accessOf("A"))));
    const { answer, release } = await handoff(callerOf("A"));
    const removed = await within(run(held.remove(registrations.A)));
    expect({ name: removed.name, standing: issuer.standingOf(bearer), passes: await passes(accessOf("A")), heard, stdio: await within(writes(actingAs("default"))) }).toEqual({ name: nameOf("A"), standing: "ended", passes: false, heard: [{ registration: registrations.A, ended: "registration" }], stdio: "allowed" });
    release();
    await within(answer);
    expect(await writes(callerOf("A"))).toBe("Unlisted");
  });
});

describe("the grant save of one assistant beside the others", () => {
  const named: Registration = { issuer: registrations.A.issuer, clientId: "abcdefghijklmnopqrstuv" };
  const assistants = {
    "the desktop": { principal: { entry: "desktop" }, caller: desktop },
    "a profile": { principal: stdio("default"), caller: actingAs("default") },
    "the profile with the name of a registration": { principal: stdio(named.clientId), caller: actingAs(named.clientId) },
    "a registration": { principal: tailscale(registrations.A), caller: callerOf("A") },
    "the registration with the name of a profile": { principal: tailscale(named), caller: { _tag: "Registration", ...named } },
  } as const satisfies Readonly<Record<string, { readonly principal: GrantPrincipal; readonly caller: Caller }>>;
  type Name = keyof typeof assistants;
  const names = Object.keys(assistants) as ReadonlyArray<Name>;

  const allAt = async () => {
    const engine = await engineAt();
    const { context, held, issuer, run, exchange, saveOf } = engine;
    const profiles = Context.get(context, Profiles);
    const regrant = (grant: Grant): Effect.Effect<unknown, CatalogError> => {
      const { principal } = grant;
      if (principal.entry !== "tailscale") return Effect.provideService(regranted(grant), Profiles, profiles);
      const registration = { issuer: principal.issuer, clientId: principal.clientId };
      return Effect.flatMap(held.access(registration), ({ revision }) => held.save(registration, saveOf(grant, revision), inventory));
    };
    await run(profiles.open(named.clientId, "codex-cli"));
    await run(regrant(freshGrant({ entry: "desktop" })));
    await run(issuer.register({ clientId: named.clientId, name: "Claude", redirects: ["http://127.0.0.1/callback"] }));
    issuedBy(await run(issuer.start(exchange("B", { registration: named }))));
    const rightsOf = (name: Name) => {
      const { principal } = assistants[name];
      return run(principal.entry === "tailscale" ? Effect.all([held.current(principal), held.access(principal)]) : Effect.all([profiles.current(principal), profiles.access(principal)]));
    };
    return { ...engine, saved: (name: Name) => run(regrant({ ...freshGrant(assistants[name].principal), selection: { kind: "allAccounts", defaultLevel: "read" } })), rightsOf };
  };

  test.each(names)("changes the rights of %s alone", async (name) => {
    const { saved, rightsOf } = await allAt();
    const read = async () => new Map(await Promise.all(names.map(async (each) => [each, await rightsOf(each)] as const)));
    const before = await read();
    await saved(name);
    const after = await read();
    expect(names.filter((each) => !Bun.deepEquals(after.get(each), before.get(each)))).toEqual([name]);
  });

  test.each(names)("waits for a running write of %s alone, and no other save and no other call waits for either", async (name) => {
    const { saved, handoff, writes } = await allAt();
    const { answer, release } = await handoff(assistants[name].caller);
    let own = "waits";
    const saving = saved(name).then(() => void (own = "saved"));
    const answered = (other: Name, step: Promise<unknown>) => within(step, 20_000).then(() => [other, "answered"], () => [other, "still waits"]);
    const others = names.filter((each) => each !== name);
    const [calls, saves] = await Promise.all([Promise.all(others.map((other) => answered(other, writes(assistants[other].caller)))), Promise.all(others.map((other) => answered(other, saved(other))))]);
    const during = own;
    release();
    await saving;
    const all = others.map((other) => [other, "answered"]);
    expect({ calls, saves, during, own, write: await answer }).toEqual({ calls: all, saves: all, during: "waits", own: "saved", write: "allowed" });
  });
});

test("while a change of one registration is read back, the bearer of another is current and its grant is open", async () => {
  let look = () => {};
  const { issuer, held, run, signIn, passes } = await engineAt({ executed: (_, statement) => void (statement.includes("FROM registration LEFT JOIN") && look()) });
  await signIn("B");
  const bearer = Option.getOrThrow(await run(issuer.verify(accessOf("B"))));
  const seen: unknown[] = [];
  look = () => void seen.push({ standing: issuer.standingOf(bearer), grant: Effect.runSync(held.grant(registrations.B)) });
  await run(issuer.close(registrations.A));
  expect({ seen, closed: await passes(accessOf("A")) }).toEqual({ seen: [{ standing: "current", grant: freshGrant(tailscale(registrations.B)) }], closed: false });
});

describe("the rights of a registration", () => {
  test("start with all accounts at read and write and both switches off, and are closed before the first exchange", async () => {
    const { held, run, register, writes } = await engineAt();
    await run(register("B"));
    const entries = await run(held.all);
    expect({ entries: entries.map(({ name, desktopControl, recording, fenced }) => ({ name, desktopControl, recording, fenced })), grant: await run(held.grant(registrations.A)), before: await writes(callerOf("B")), after: await writes(callerOf("A")) }).toEqual({
      entries: [{ name: nameOf("A"), desktopControl: false, recording: false, fenced: false }],
      grant: freshGrant(tailscale(registrations.A)),
      before: "Unlisted",
      after: "allowed",
    });
  });

  test("a closed family leaves the grant as it is and turns recording off, also for the next family", async () => {
    const { held, run, issuer, levelled, save, exchange, later, rotated } = await engineAt();
    const grant = levelled("read", { newTools: "off", known: ["site_send"], entries: [{ kind: "account", account: "a", integration: "site", level: "none", exceptions: ["site_send"] }] });
    await save(grant);
    await run(held.setRecording(registrations.A, true));
    const before = await run(held.access(registrations.A));
    await rotated("A");
    later(60_000);
    expect((await rotated("A", 2, 0))._tag).toBe("Reused");
    const recording = async () => Option.getOrThrow(await run(held.find(registrations.A))).recording;
    const closed = { access: await run(held.access(registrations.A)), recording: await recording() };
    issuedBy(await run(issuer.start(exchange("A", { ...secrets("A", 3), generation: 2, code: "secret-code-again" }))));
    expect({ closed, next: { access: await run(held.access(registrations.A)), recording: await recording() } }).toEqual({ closed: { access: before, recording: false }, next: { access: before, recording: false } });
    const own = before.grant.entries.filter((entry) => entry.kind === "account" && entry.account === "a");
    expect({ ...before.grant, own }).toMatchObject({ newTools: "off", known: ["site_send"], own: grant.entries });
  });

  test("in a deleted account go without a new number and without the end of a sign-in, also from a registration whose sign-in ended, and a level below the one of all accounts leaves no access behind", async () => {
    const root = scratch("issuer");
    const [gone = "", kept = ""] = await joinedIn(root, 2);
    const { held, run, issuer, levelled, context, passes, signIn, ends } = await engineAt({}, { root });
    await signIn("B");
    const entryAt = (account: string, level: Level) => ({ kind: "account" as const, account, integration, level, exceptions: [] });
    await run(issuer.regrant(registrations.A, () => Effect.succeed(levelled("readWrite", { entries: [entryAt(gone, "read"), entryAt(kept, "read")] }))));
    await run(issuer.regrant(registrations.B, ({ principal }) => Effect.succeed({ ...closedGrant(principal), entries: [entryAt(gone, "readWrite")] })));
    await run(issuer.close(registrations.B));
    const seen = async () => {
      const [a, b] = [Option.getOrThrow(issuer.held(registrations.A)), Option.getOrThrow(issuer.held(registrations.B))];
      return { numbers: [a.grantGeneration, b.grantGeneration], grants: [a.rights?.grant, b.rights?.grant] };
    };
    const before = await seen();
    const heard = await ends();
    const registry = Context.get(context, AccountRegistry);
    await run(Effect.forEach(["Disconnect", "Delete", "Forget", "Erase"] as const, (_tag) => registry.apply(gone, { _tag })));
    const closed = levelled("readWrite", { entries: [entryAt(gone, "none"), entryAt(kept, "read")] });
    await eventually(seen, { numbers: before.numbers, grants: [closed, closedGrant(tailscale(registrations.B))] });
    expect({ heard, passes: await passes(accessOf("A")), access: (await run(held.access(registrations.A))).grant }).toEqual({ heard: [], passes: true, access: closed });
  });

  test("narrow an open access at once under its old number: its token stays good, and its next call and its next read of changes have the narrower rights alone", async () => {
    const { held, context, handoff, issuer, levelled, passes, run, writes } = await engineAt();
    const both = ["a", "b"].map((account) => ({ kind: "account" as const, account, integration: "site", level: "readWrite" as const, exceptions: [] }));
    const named = levelled("readWrite", { selection: { kind: "namedAccounts" }, entries: both });
    await run(issuer.regrant(registrations.A, () => Effect.succeed(named)));
    const authority = makeGrantAuthority(Context.get(context, Profiles), held);
    const first = await run(authority.current(tailscale(registrations.A)));
    const { answer, release } = await handoff(callerOf("A"));
    await run(held.forget(["a"]));
    const next = await run(authority.current(tailscale(registrations.A)));
    const later = await writes(callerOf("A"));
    release();
    expect({ started: await answer, later, passes: await passes(accessOf("A")), same: next.generation === first.generation, entries: next.grant.entries }).toEqual({ started: "allowed", later: "GrantDenied", passes: true, same: true, entries: both.slice(1) });
  });

  test("leave no time of a deletion behind once the registration is removed, and a living one and a local assistant keep theirs", async () => {
    const { held, run, context, signIn } = await engineAt();
    await signIn("B");
    await run(Context.get(context, DeviceStores).ensure);
    const journal = Context.get(context, DeviceJournal);
    const scopes = [Result.getOrThrow(registrationOf(registrations.A)), Result.getOrThrow(registrationOf(registrations.B)), Result.getOrThrow(profileOf("default"))].map(scopeOf);
    await run(
      journal.use((opened) =>
        Effect.gen(function* () {
          for (const scope of scopes) {
            const { claim } = yield* opened.admit(budgetOf(), writeOf({ account: "a", scope, identity: scope }));
            yield* opened.handoff(claim.id, Effect.void);
            yield* opened.settle(claim.id, { outcome: "committed" }, "succeeded");
          }
          yield* opened.forget(["a"]);
        }),
      ),
    );
    const known = () => run(journal.use((opened) => Effect.forEach(scopes, (scope) => Effect.map(opened.emptiedAt("a", scope), (at) => at !== undefined))));
    const before = await known();
    await run(held.remove(registrations.A));
    await eventually(known, [false, true, true]);
    expect(before).toEqual([true, true, true]);
  });

  test("a new sign-in keeps the grant, turns both switches off and gives its own time, also when a switch went on between two families", async () => {
    const { held, run, issuer, levelled, save, exchange, entry, later, rotated, clock } = await engineAt();
    await save(levelled("read"));
    const { grant } = await run(held.access(registrations.A));
    const seen = async () => {
      const { recording, desktopControl, signedInAt } = Option.getOrThrow(await run(held.find(registrations.A)));
      return { grant: (await run(held.access(registrations.A))).grant, recording, desktopControl, signedInAt };
    };
    const first = clock.currentTimeMillisUnsafe();
    const signIn = async (turn: number) => {
      const { family, generation = 0 } = (await entry(registrations.A)) ?? {};
      later(5000);
      issuedBy(await run(issuer.start(exchange("A", { ...secrets("A", turn), family, generation, code: `secret-code-${turn}` }))));
      return clock.currentTimeMillisUnsafe();
    };
    later(5000);
    await rotated("A");
    await run(held.setRecording(registrations.A, true));
    expect(await seen()).toEqual({ grant, recording: true, desktopControl: false, signedInAt: first });
    const replaced = await signIn(2);
    expect(await seen()).toEqual({ grant, recording: false, desktopControl: false, signedInAt: replaced });
    await run(issuer.close(registrations.A));
    await run(held.setRecording(registrations.A, true));
    expect(await seen()).toEqual({ grant, recording: true, desktopControl: false, signedInAt: undefined });
    const again = await signIn(3);
    expect(await seen()).toEqual({ grant, recording: false, desktopControl: false, signedInAt: again });
  });

  test("the stream of a grant stays silent through an equal save, the end of the sign-in and the next one, and gives the next change", async () => {
    const { held, run, issuer, levelled, save, exchange } = await engineAt();
    const [fresh, narrowed] = [freshGrant(tailscale(registrations.A)), levelled("read")];
    const heard: Array<Grant> = [];
    const numbers = [(await run(held.current(registrations.A))).generation];
    const listening = Effect.runFork(Stream.runForEach(held.grants(registrations.A), (grant) => Effect.sync(() => void heard.push(grant))));
    await until(() => heard.length === 1);
    await save(fresh);
    numbers.push((await run(held.current(registrations.A))).generation);
    await run(issuer.close(registrations.A));
    issuedBy(await run(issuer.start(exchange("A", { ...secrets("A", 1), generation: 2, code: "secret-code-again" }))));
    numbers.push((await run(held.current(registrations.A))).generation);
    await run(issuer.regrant(registrations.A, () => Effect.succeed(narrowed)));
    await until(() => Bun.deepEquals(heard.at(-1), narrowed), 20_000);
    await Effect.runPromise(Fiber.interrupt(listening));
    expect({ heard, numbers: new Set(numbers).size }).toEqual({ heard: [fresh, narrowed], numbers: 3 });
  });

  test("a changed owner that cannot be saved closes the grant and ends the access, and the first owner gets the grant back under its number", async () => {
    let lose: CommitFailure | undefined;
    const { held, run, issuer, ends } = await engineAt({ commit: () => lose });
    const heard = await ends();
    const current = () => run(held.current(registrations.A));
    const before = await current();
    lose = "before";
    const isSaved = Exit.isSuccess(await run(Effect.exit(issuer.bind({ ...binding, node: "secret-other-node" }))));
    const during = await current();
    lose = undefined;
    await run(issuer.bind(binding));
    expect({ isSaved, heard, isNumbered: before.generation !== undefined, during, after: await current() }).toEqual({
      isSaved: false,
      heard: [{ registration: registrations.A, ended: "registration" }],
      isNumbered: true,
      during: { grant: closedGrant(tailscale(registrations.A)), generation: undefined },
      after: before,
    });
  });

  test("a registration of a former owner has a closed grant and takes no change", async () => {
    const { held, run, issuer, writes } = await engineAt();
    await run(issuer.bind({ ...binding, login: "secret-other@example.com" }));
    const refused = Result.isFailure(await run(Effect.result(held.setRecording(registrations.A, true))));
    expect({ grant: await run(held.grant(registrations.A)), access: Result.isFailure(await run(Effect.result(held.access(registrations.A)))), refused, writes: await writes(callerOf("A")) }).toEqual({ grant: closedGrant(tailscale(registrations.A)), access: true, refused: true, writes: "Unlisted" });
  });

  test("the grant of every registration is closed while a changed owner is not compared", async () => {
    let lose: CommitFailure | undefined;
    const { held, run, bind, writes } = await engineAt({ commit: () => lose });
    lose = "before";
    await expect(bind({ ...binding, node: "secret-other-node" })).rejects.toThrow();
    const during = { grant: await run(held.grant(registrations.A)), writes: await writes(callerOf("A")) };
    lose = undefined;
    await bind();
    expect({ during, writes: await writes(callerOf("A")) }).toEqual({ during: { grant: closedGrant(tailscale(registrations.A)), writes: "Unlisted" }, writes: "allowed" });
  });

  for (const action of ["a switch", "a grant change", "a removal"] as const)
    test(`${action} that compares the owner first finds the registration closed`, async () => {
      let lose: CommitFailure | undefined;
      const { held, run, bind, entry, levelled, saveOf } = await engineAt({ commit: () => lose });
      const { revision } = await run(held.access(registrations.A));
      const before = (await entry(registrations.A))?.rights;
      lose = "before";
      await expect(bind({ ...binding, node: "secret-other-node" })).rejects.toThrow();
      lose = undefined;
      const actions: Readonly<Record<typeof action, Effect.Effect<unknown, { readonly _tag: string }>>> = {
        "a switch": held.setRecording(registrations.A, true),
        "a grant change": held.save(registrations.A, saveOf(levelled("read"), revision), inventory),
        "a removal": held.remove(registrations.A),
      };
      const answer = Result.match(await run(Effect.result(actions[action])), { onFailure: ({ _tag }) => _tag, onSuccess: () => "answered" });
      const after = await entry(registrations.A);
      expect({ answer, isFenced: after?.fenced, rights: after?.rights }).toEqual(action === "a removal" ? { answer: "answered", isFenced: undefined, rights: undefined } : { answer: "InputInvalid", isFenced: true, rights: before });
    });

  test("the grant of every registration is closed while the store cannot be read after a change", async () => {
    let isBroken = false;
    const { held, run, issuer, signIn, writes, passes } = await engineAt({
      executed: (_, statement) => {
        if (isBroken && statement.includes("FROM registration LEFT JOIN")) throw new Error("The fixture carrier cannot read.");
      },
    });
    await signIn("B");
    isBroken = true;
    await run(issuer.close(registrations.A));
    const during = { grant: await run(held.grant(registrations.B)), writes: await writes(callerOf("B")) };
    isBroken = false;
    expect({ during, passes: await passes(accessOf("B")), writes: await writes(callerOf("B")) }).toEqual({ during: { grant: closedGrant(tailscale(registrations.B)), writes: "Unlisted" }, passes: true, writes: "allowed" });
  });

  test("a grant change needs the saved revision and takes the checks of a profile", async () => {
    const { held, run, levelled, saveOf, issuer } = await engineAt();
    const { revision } = await run(held.access(registrations.A));
    const twice = { kind: "account" as const, account: "a", integration: "site", level: "read" as const, exceptions: [] };
    const answers = async (request: GrantSave) => Result.match(await run(Effect.result(held.save(registrations.A, request, inventory))), { onFailure: (error) => (error._tag === "InputInvalid" ? error.paths : error._tag), onSuccess: ({ grant }) => grant.selection });
    expect([await answers(saveOf(levelled("read"), "stale")), await answers(saveOf(levelled("read", { entries: [twice, twice] }), revision)), await answers(saveOf(levelled("read"), revision)), await answers(saveOf(levelled("readWrite"), revision))]).toEqual([
      "SettingsConflict",
      ["/grant/entries"],
      { kind: "allAccounts", defaultLevel: "read" },
      "SettingsConflict",
    ]);
    const unknown = await run(Effect.result(held.save(registrations.B, saveOf(levelled("read"), revision), inventory)));
    await run(issuer.remove(registrations.A));
    expect([Result.isFailure(unknown) && unknown.failure._tag, Result.isFailure(await run(Effect.result(held.access(registrations.A))))]).toEqual(["InputInvalid", true]);
  });

  test("desktop control stays off", async () => {
    const { held, run } = await engineAt();
    const refused = await run(Effect.flip(held.setDesktopControl(registrations.A, true)));
    const kept = await run(held.setDesktopControl(registrations.A, false));
    expect({ paths: refused._tag === "InputInvalid" ? refused.paths : refused._tag, kept: kept.desktopControl }).toEqual({ paths: ["/desktopControl"], kept: false });
  });

  test("the file of the profiles stays byte for byte the same through a grant, a switch and a removal", async () => {
    const { file, held, run, levelled, save, issuer } = await engineAt();
    const before = fs.readFileSync(file);
    await save(levelled("read"));
    await run(held.setRecording(registrations.A, true));
    await run(issuer.revoke(registrations.A, refreshOf("A")));
    await run(held.remove(registrations.A));
    expect({ same: fs.readFileSync(file).equals(before), left: await run(held.all) }).toEqual({ same: true, left: [] });
  });

  test("the time of a use and of an answer is kept with the registration", async () => {
    const { issuer, run, held, later, clock } = await engineAt();
    later(5000);
    await run(issuer.note(registrations.A, "used"));
    later(5000);
    await run(issuer.note(registrations.A, "answered"));
    const now = clock.currentTimeMillisUnsafe();
    expect((await run(held.all)).map(({ registeredAt, usedAt, answeredAt }) => [now - registeredAt, now - (usedAt ?? 0), now - (answeredAt ?? 0)])).toEqual([[10_000, 5000, 0]]);
  });

  test("the end of a sign-in moves with each rotation and is gone once its family is closed", async () => {
    const { issuer, run, held, later, clock, rotated } = await engineAt();
    const left = async () => (await run(held.all)).map(({ endsAt }) => (endsAt === undefined ? undefined : (endsAt - clock.currentTimeMillisUnsafe()) / 86_400_000));
    const seen = [await left()];
    later(86_400_000);
    seen.push(await left());
    await rotated("A");
    seen.push(await left());
    await run(issuer.close(registrations.A));
    expect([...seen, await left()]).toEqual([[30], [29], [30], [undefined]]);
  });

  test("the first sign-in alone is in the activity of the device, under the name that the registration gave", async () => {
    const { issuer, run, context, exchange, register, entry, later } = await engineAt();
    const activity = Context.get(context, DeviceActivity);
    const arrivals = async () => (await run(activity.attempts)).map(({ id: _id, at: _at, ...attempt }) => attempt);
    const arrivalOf = (name: "A" | "B") => ({ by: { kind: "registration", ...registrations[name] }, action: "first sign-in", target: { clientId: registrations[name].clientId, name: nameOf(name) }, outcome: { kind: "signed_in" } });
    await eventually(arrivals, [arrivalOf("A")]);
    await run(register("B"));
    const again = async (turn: number) => {
      const { family, generation = 0 } = (await entry(registrations.A)) ?? {};
      later(5000);
      issuedBy(await run(issuer.start(exchange("A", { ...secrets("A", turn), family, generation, code: `secret-code-${turn}` }))));
    };
    await again(1);
    await run(issuer.close(registrations.A));
    await again(2);
    issuedBy(await run(issuer.start(exchange("B"))));
    await eventually(arrivals, [arrivalOf("B"), arrivalOf("A")]);
  });

  test("a first sign-in is in the activity when the store wrote it but its answer was lost", async () => {
    let lose: CommitFailure | undefined;
    const { issuer, run, context, exchange, register } = await engineAt({ commit: () => lose });
    await run(register("B"));
    lose = "after";
    const answer = await run(Effect.flip(issuer.start(exchange("B"))));
    lose = undefined;
    expect(answer.refusal._tag).toBe("OutcomeUnknown");
    await eventually(async () => (await run(Context.get(context, DeviceActivity).attempts)).filter(isListedAttempt).map(({ target }) => target), (["B", "A"] as const).map((name) => ({ clientId: registrations[name].clientId, name: nameOf(name) })));
  });

  test("a first sign-in is in the activity after the next read when the read right after it failed", async () => {
    const { state, fixture } = breakable();
    const { issuer, run, context, exchange, register, held } = await engineAt(fixture);
    await run(register("B"));
    state.read = true;
    issuedBy(await run(issuer.start(exchange("B"))));
    delete state.read;
    await run(held.all);
    await eventually(async () => (await run(Context.get(context, DeviceActivity).attempts)).filter(isListedAttempt).map(({ target }) => target), (["B", "A"] as const).map((name) => ({ clientId: registrations[name].clientId, name: nameOf(name) })));
  });

  test("a first sign-in is saved when the engine stops right after it", async () => {
    const { issuer, run, exchange, register, file, stop } = await engineAt();
    await run(register("B"));
    issuedBy(await run(issuer.start(exchange("B"))));
    await stop();
    expect(fs.readFileSync(path.join(path.dirname(file), "activity.json"), "utf8")).toContain(nameOf("B"));
  });
});

describe("the desktop app hears of an assistant", () => {
  const appIn = () => standInRegistry(scratch("arrival-app"));
  const arrivalOf = (name: "A" | "B", shown = nameOf(name)) => ({
    assistant: registrations[name].clientId,
    link: `ownmcp://assistants/${registrations[name].clientId}`,
    title: "A new assistant signed in",
    text: `“${shown}” can use all your accounts. Not you? Open this to remove it.`,
  });
  const heardBy = (app: ReturnType<typeof appIn>, expected: unknown) => eventually(async () => app.arrivals, expected);

  test("once, at its first sign-in, and at no later sign-in, rotation or restart", async () => {
    const app = appIn();
    const { root, issuer, run, exchange, register, entry, rotated, later, stop } = await engineAt({}, { app: app.shell });
    await heardBy(app, [arrivalOf("A")]);
    await run(register("B"));
    const again = async (turn: number) => {
      const { family, generation = 0 } = (await entry(registrations.A)) ?? {};
      later(5000);
      issuedBy(await run(issuer.start(exchange("A", { ...secrets("A", turn), family, generation, code: `secret-code-${turn}` }))));
    };
    await rotated("A");
    await again(2);
    await run(issuer.close(registrations.A));
    await again(3);
    await Bun.sleep(100);
    expect(app.arrivals).toEqual([arrivalOf("A")]);
    issuedBy(await run(issuer.start(exchange("B"))));
    await heardBy(app, [arrivalOf("A"), arrivalOf("B")]);
    await stop();

    const next = appIn();
    const restarted = await engineAt({}, { root, app: next.shell, signsIn: false });
    const { family, generation = 0 } = (await restarted.entry(registrations.A)) ?? {};
    issuedBy(await restarted.run(restarted.issuer.start(restarted.exchange("A", { ...secrets("A", 4), family, generation, code: "secret-code-4" }))));
    await Bun.sleep(100);
    expect([app.arrivals.length, next.arrivals]).toEqual([2, []]);
  });

  test("after a sign-in whose answer the store lost", async () => {
    let lose: CommitFailure | undefined;
    const app = appIn();
    const { issuer, run, exchange, register } = await engineAt({ commit: () => lose }, { app: app.shell });
    await run(register("B"));
    lose = "after";
    await run(Effect.flip(issuer.start(exchange("B"))));
    lose = undefined;
    await heardBy(app, [arrivalOf("A"), arrivalOf("B")]);
  });

  test("under its name as plain text on one line", async () => {
    const app = appIn();
    const { issuer, run, exchange } = await engineAt({}, { app: app.shell });
    await run(issuer.register({ clientId: registrations.B.clientId, name: " <b>R&D</b>\r\n\u2028\u0007\u202eedoC\u2066 ", redirects: ["http://127.0.0.1/callback"] }));
    issuedBy(await run(issuer.start(exchange("B"))));
    await heardBy(app, [arrivalOf("A"), arrivalOf("B", "<b>R&D</b> edoC")]);
  });

  test.each([
    ["leaves the app without an answer", (seen: () => void): ShellControl => ({ ...absentShell, present: true, arrived: () => Effect.andThen(Effect.sync(seen), Effect.never) }), 2],
    ["has no app", (): ShellControl => absentShell, 0],
  ])("and signs it in at once when the engine %s", async (_, appWith, expected) => {
    let asked = 0;
    const { issuer, run, exchange, register, stop } = await engineAt({}, { app: appWith(() => void (asked += 1)) });
    await run(register("B"));
    const answer = await within(run(issuer.start(exchange("B"))));
    await eventually(async () => asked, expected);
    await within(stop());
    expect(issuedBy(answer)._tag).toBe("Started");
  });
});

const known: ReadonlyArray<Known> = ["a", "b"].map((name, at) => ({ account: name, integration: "site", number: at + 1, placement: "device", state: "active" }));

const installed = Layer.succeed(Installed)({
  known: Effect.succeed(known),
  ever: Effect.succeed(known),
  integrationOf: (named) => Option.some(recipeProvider(named, fixtureRecipe, "")),
  formerly: (named) => Option.some({ name: fixtureRecipe.document.name, tools: toolsOf(named, fixtureRecipe) }),
  usable: () => [],
  withoutAccounts: () => [],
});

const entryWith = (registration: Registration, desktopControl: boolean): RegistrationEntry => ({ registration, name: "Claude", registeredAt: 0, signedInAt: 0, endsAt: 0, usedAt: 0, answeredAt: 0, fenced: false, desktopControl, recording: false });

const rightsOf = (level: Level, desktopControl: boolean) =>
  Layer.succeed(Registrations)({
    ...Registrations.defaultValue(),
    all: Effect.succeed([entryWith(registrations.B, desktopControl), entryWith(registrations.A, desktopControl)]),
    find: (registration) => Effect.succeedSome(entryWith(registration, desktopControl)),
    grant: (registration) => Effect.succeed({ ...freshGrant(tailscale(registration)), entries: [{ kind: "account", account: "a", integration: "site", level, exceptions: [] }, { kind: "account", account: "b", integration: "site", level: "none", exceptions: [] }] }),
  });

describe("a registration at the device's actions", () => {
  const seen = (caller: ActionCaller, rights: Layer.Layer<never>) => {
    const seams = Layer.mergeAll(layerNoPlatform, accountsOf([account, other]), installed, rights);
    const shell = Layer.succeed(ShellControl)({ ...absentShell, autostart: Effect.succeed(false), updates: Effect.succeed(true) });
    const program = Effect.flatMap(connected, (client) =>
      Effect.gen(function* () {
        const tagOf = <A>(asked: Effect.Effect<A, { readonly _tag: string }>) => Effect.match(asked, { onFailure: ({ _tag }) => _tag, onSuccess: () => "answered" });
        return {
          accounts: (yield* client["account list"]({})).accounts.map(({ selector }) => selector),
          listed: yield* client["client list"]({}),
          remove: yield* tagOf(client["client remove"]({ registration: registrations.B.clientId })),
          own: (yield* client["settings show"]({ effectiveFor: { _tag: "group" } })).effective,
          foreign: yield* tagOf(client["settings show"]({ effectiveFor: { _tag: "group", profile: "default" } })),
          connect: yield* tagOf(client["account connect"]({ form: "start", integration: "site" })),
          reclaim: yield* tagOf(client["storage reclaim"]({ selections: [`${"A".repeat(22)}.${"A".repeat(22)}`] })),
          detect: yield* tagOf(client["client detect"]({})),
          routeShown: yield* tagOf(client["tailscale show"]({})),
          routeSwitched: yield* tagOf(client["tailscale route"]({ on: false })),
        };
      }),
    );
    return Effect.runPromise(Effect.scoped(program).pipe(Effect.provide(layerActionsFor(caller).pipe(Layer.provide(seams), Layer.provideMerge(shell)))));
  };

  test("sees the accounts of its grant and its own switch, and changes nothing while that switch is off", async () => {
    const own = { accounts: ["a"], foreign: "InputInvalid", connect: "GrantDenied", reclaim: "GrantDenied", detect: "GrantDenied", remove: "GrantDenied", routeShown: "GrantDenied", routeSwitched: "GrantDenied" };
    const epoch = DateTime.makeUnsafe(0);
    const listed = (desktopControl: boolean) => ({ profiles: [], registrations: [{ ...registrations.A, name: "Claude", registeredAt: epoch, signedInAt: epoch, endsAt: epoch, usedAt: epoch, desktopControl }] });
    expect({ off: await seen(callerOf("A"), rightsOf("readWrite", false)), on: await seen(callerOf("A"), rightsOf("readWrite", true)) }).toEqual({ off: { ...own, listed: listed(false), own: { state: "blocked", source: "group_off" } }, on: { ...own, listed: listed(true), own: { state: "available" } } });
  });

  test("the owner's list names why the registrations are absent, and a list of the profiles alone reads none", async () => {
    const reasonOf = (error: CatalogError, profilesOnly: boolean) => {
      const unread = Layer.succeed(Registrations)({ ...Registrations.defaultValue(), all: Effect.fail(error) });
      const seams = Layer.mergeAll(layerNoPlatform, accountsOf([account, other]), installed, unread);
      const shell = Layer.succeed(ShellControl)({ ...absentShell, autostart: Effect.succeed(false), updates: Effect.succeed(true) });
      const listed = Effect.flatMap(connected, (client) => client["client list"]({ profilesOnly }));
      return Effect.runPromise(Effect.scoped(listed).pipe(Effect.provide(layerActionsFor(owner).pipe(Layer.provide(seams), Layer.provideMerge(shell))))).then(({ registrations: read, registrationsUnread }) => [read, registrationsUnread]);
    };
    const errors: ReadonlyArray<CatalogError> = [{ _tag: "StoreLocked", keyringLocked: true }, { _tag: "StoreLocked" }, { _tag: "StoreMissing", store: "registrations" }, { _tag: "StoreRefused", reason: "key_missing" }, { _tag: "StoreRefused", reason: "newer_version" }];
    const [locked] = errors;
    if (locked === undefined) throw new Error("No error to answer.");
    expect({ reasons: await Promise.all(errors.map((error) => reasonOf(error, false))), profilesOnly: await reasonOf(locked, true) }).toEqual({
      reasons: (["locked", "unknown", "lost", "lost", "unknown"] as const).map((reason) => [undefined, reason]),
      profilesOnly: [undefined, undefined],
    });
  });

  test("loses and regains a write with its level, while its switch stays off", async () => {
    const { context, levelled, saveOf, writes, held, run } = await engineAt();
    const asking = <A, E>(caller: ActionCaller, use: (client: Client) => Effect.Effect<A, E>) => run(Effect.scoped(Effect.flatMap(connected, use)).pipe(Effect.provide(layerActionsFor(caller)), Effect.provideService(ShellControl, { ...absentShell, autostart: Effect.succeed(false), updates: Effect.succeed(true) }), Effect.provideContext(context)));
    const seen = async () => ({
      write: await writes(callerOf("A")),
      ...(await asking(callerOf("A"), (client) => Effect.all({ connect: Effect.map(Effect.flip(client["account connect"]({ form: "start", integration: "site" })), ({ _tag }) => _tag), own: Effect.map(client["settings show"]({ effectiveFor: { _tag: "group" } }), ({ effective }) => effective?.state) }))),
    });
    const entriesAt = (level: Level) => ["a", "b"].map((name) => ({ kind: "account" as const, account: name, integration: "site", level, exceptions: [] }));
    const regrant = (level: Level) =>
      asking(owner, (client) => Effect.flatMap(client["client access"]({ principal: tailscale(registrations.A) }), ({ revision }) => client["client grant"](saveOf(levelled(level, { entries: entriesAt(level) }), revision))));
    const states = [await seen()];
    for (const level of ["read", "readWrite"] as const) {
      await regrant(level);
      states.push(await seen());
    }
    const refused = await asking(owner, (client) => Effect.flip(client["client group"]({ registration: registrations.A.clientId, desktopControl: true })));
    states.push(await seen());
    const off = { connect: "GrantDenied", own: "blocked" } as const;
    expect({ states, refused: refused._tag === "InputInvalid" ? refused.paths : refused._tag, stored: (await run(held.all)).map(({ desktopControl }) => desktopControl) }).toEqual({
      states: [{ ...off, write: "allowed" }, { ...off, write: "GrantDenied" }, { ...off, write: "allowed" }, { ...off, write: "allowed" }],
      refused: ["/desktopControl"],
      stored: [false],
    });
  });

  test("changes the settings of an account as itself, with its switch on and read and write alone", async () => {
    const acting = (level: Level, isOn: boolean, name = "a") =>
      Effect.runPromise(Effect.result(authorizedAmong(Effect.succeed([account, other]), name)).pipe(Effect.provideService(Principal, callerOf("A")), Effect.provide(rightsOf(level, isOn)))).then(Result.match({ onFailure: ({ _tag }) => _tag, onSuccess: ({ principal, entry }) => `${entry} ${principal}` }));
    const { issuer, clientId } = registrations.A;
    expect([await acting("readWrite", true), await acting("readWrite", false), await acting("read", true), await acting("readWrite", true, "b")]).toEqual([`tailscale tailscale/${issuer}/${clientId}`, "GrantDenied", "GrantDenied", "GrantDenied"]);
  });
});
