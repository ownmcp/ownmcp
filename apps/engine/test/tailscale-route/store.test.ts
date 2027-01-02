import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Grant, Registration } from "@ownmcp.dev/contracts/grant";
import { Carrier, CarrierUnavailable } from "@ownmcp.dev/mirror/carrier";
import { keyFor, unavailable as noKey } from "@ownmcp.dev/mirror/credential";
import { create, StoreRefused } from "@ownmcp.dev/mirror/store";
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Option, Result, Scope } from "effect";
import { stores } from "../../src/daemon.ts";
import { registrationsFile, registrationsMarker } from "../../src/mirror-layout.ts";
import { freshGrant, tailscale } from "../../src/profiles.ts";
import { unauthorized, unavailable } from "../../src/tailscale-route/checks.ts";
import { type AccessEnd, IssuerUnavailable, makeIssuer, type RegistrationsFull } from "../../src/tailscale-route/issuer/issuer.ts";
import { issuerMigrations } from "../../src/tailscale-route/issuer/migrations.ts";
import { scratch } from "../harness.ts";
import { fileCredentials, keyFile, servicesAt } from "../mirror-start.ts";
import { type CommitFailure, enrolled, enrolmentOf, fixtureRecipes, fixtureSite, platformAt, runDaemon, scriptedLease, seedAccounts, sourceWith, testEndpoint } from "../platform-engine.ts";
import { closeRoutes, issuer as origin, listen, onEnd, openRoute, raw, registrations, within } from "./harness.ts";
import { accessOf, binding, issuedBy, issuerAt, moving, nameOf, refreshOf, secrets } from "./issuer.ts";
import { routeOpenedBeside } from "./served.ts";

afterEach(closeRoutes);

const minute = 60_000;

const hour = 60 * minute;

const day = 24 * hour;

const rootOf = () => scratch("issuer");

const keyOf = (root: string) => keyFile(root, { purpose: "issuer", account: "registrations", generation: "0" });

const registrationFiles = (root: string) => fs.readdirSync(root, { recursive: true, encoding: "utf8" }).filter((name) => name.includes("registrations"));

const refusalOf = async (run: Promise<Result.Result<unknown, IssuerUnavailable>>) => Result.match(await run, { onFailure: ({ cause, refusal }) => (cause instanceof StoreRefused ? cause.reason : refusal._tag), onSuccess: () => "answered" });

const sealable = process.platform !== "win32" && process.getuid?.() !== 0;

const tables = ["owner_binding", "registration", "registration_grant", "token", "receipt"] as const;

const storedIn = (root: string) =>
  Effect.gen(function* () {
    const sql = yield* stores.registrations(registrationsFile(root), "retained");
    return yield* Effect.forEach(tables, (table) => sql.unsafe<Readonly<Record<string, unknown>>>(`SELECT * FROM ${table}`));
  }).pipe(Effect.scoped, Effect.provide(servicesAt(root)));

const lost = (root: string) => fs.rmSync(path.join(root, "storage"), { recursive: true });

describe("the first start and a lost store", () => {
  test("an engine over a data folder with accounts makes no file of the registrations and reports nothing missing", async () => {
    const root = rootOf();
    await seedAccounts(root);
    const fixture = platformAt(root);
    const { lease } = scriptedLease(() => Effect.succeed(fixtureSite().executor));
    const daemon = runDaemon(fixture.place, testEndpoint(scratch("issuer-endpoint")), undefined, enrolmentOf(sourceWith([enrolled("a")]), lease, fixtureRecipes));
    onEnd(async () => void (await daemon.stop()));
    await daemon.announced;
    await routeOpenedBeside();
    expect({ files: registrationFiles(root), keys: fixture.createdKeys().filter((key) => key.startsWith("issuer")), logs: daemon.logs.filter((line) => line.includes("registrations")) }).toEqual({ files: [], keys: [], logs: [] });
  });

  const absentCarrier = Layer.effect(Carrier)(Effect.fail(new CarrierUnavailable({ reason: "Absent", path: "/nowhere", detail: "no carrier is there" })));

  for (const [carrier, other] of [["a carrier", undefined], ["an absent carrier", absentCarrier]] as const)
    test(`an engine over an empty data folder with ${carrier} builds neither carrier nor credentials`, async () => {
      const root = rootOf();
      const { place, builds } = platformAt(root);
      const { lease } = scriptedLease(() => Effect.succeed(fixtureSite().executor));
      const used = other === undefined ? place : { ...place, journalServices: Layer.merge(place.journalServices, other) };
      const daemon = runDaemon(used, testEndpoint(scratch("issuer-endpoint")), undefined, enrolmentOf(sourceWith([]), lease, fixtureRecipes));
      onEnd(async () => void (await daemon.stop()));
      await daemon.announced;
      await routeOpenedBeside();
      expect({ builds: builds(), files: registrationFiles(root), logs: daemon.logs.filter((line) => line.includes("registrations")) }).toEqual({ builds: { carrier: 0, credentials: 0 }, files: [], logs: [] });
    });

  for (const first of ["verify", "rotation"] as const)
    test(`a store whose key was locked at the start opens at the first ${first} after the unlock`, async () => {
      const root = rootOf();
      const time = moving();
      const before = await issuerAt(root, {}, time);
      await before.open("A");
      await before.stop();
      let isLocked = true;
      const { issuer, run, bind, passes, rotated, logs } = await issuerAt(root, { unavailable: ({ purpose }) => purpose === "issuer" && isLocked, cause: "ItemLocked" }, time);
      await expect(bind()).rejects.toBeInstanceOf(IssuerUnavailable);
      const locked = Result.match(await run(Effect.result(issuer.verify(accessOf("A")))), { onFailure: ({ refusal }) => refusal, onSuccess: () => "answered" });
      isLocked = false;
      const unlocked = first === "verify" ? await passes(accessOf("A")) : (await rotated("A"))._tag;
      expect({ locked, unlocked, after: await passes(accessOf("A")), lines: logs.length }).toEqual({ locked: { _tag: "StoreLocked", keyringLocked: true }, unlocked: first === "verify" ? true : "Rotated", after: true, lines: 1 });
    });

  test("a first switch-on that met a locked keyring leaves an empty list and no store after the unlock", async () => {
    const root = rootOf();
    let isLocked = true;
    const { issuer, run, open, passes } = await issuerAt(root, { unavailable: ({ purpose }) => purpose === "issuer" && isLocked, cause: "ItemLocked" });
    const switchedOn = Result.isSuccess(await run(Effect.result(issuer.provisioned)));
    isLocked = false;
    const list = Result.getOrElse(await run(Effect.result(issuer.registered)), ({ refusal }) => refusal);
    expect({ switchedOn, list, files: registrationFiles(root) }).toEqual({ switchedOn: false, list: [], files: [] });
    await open("A");
    expect(await passes(accessOf("A"))).toBe(true);
  });

  test("ten requests during one look at a locked keyring share it, and a later one looks again", async () => {
    const root = rootOf();
    const first = await issuerAt(root);
    await first.open("A");
    await first.stop();
    const [reached, released] = [Deferred.makeUnsafe<void>(), Deferred.makeUnsafe<void>()];
    let looks = 0;
    let look: Effect.Effect<unknown> = Effect.void;
    const lookup = () => Effect.suspend(() => ((looks += 1), Effect.as(look, noKey("ItemLocked"))));
    const { issuer, run } = await issuerAt(root, { credentials: { ...fileCredentials(root), lookup } });
    const asked = async () => Result.match(await run(Effect.result(issuer.verify(accessOf("A")))), { onFailure: ({ refusal }) => refusal, onSuccess: () => "answered" });
    look = Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(released));
    looks = 0;
    const waiting = Array.from({ length: 10 }, asked);
    await within(Effect.runPromise(Deferred.await(reached)));
    Deferred.doneUnsafe(released, Exit.void);
    const refusals = await within(Promise.all(waiting));
    const during = looks;
    const locked = { _tag: "StoreLocked", keyringLocked: true } as const;
    expect({ during, refusals, later: await asked(), after: looks }).toEqual({ during: 1, refusals: Array.from({ length: 10 }, () => locked), later: locked, after: 2 });
  });

  test.skipIf(!sealable)("a data folder that cannot be read counts as a store that is there", async () => {
    const [root, keys] = [rootOf(), rootOf()];
    const options = { credentials: fileCredentials(keys) };
    const first = await issuerAt(root, options);
    await first.open("A");
    await first.stop();
    fs.chmodSync(root, 0o000);
    onEnd(async () => fs.chmodSync(root, 0o700));
    const { issuer, run, logs } = await issuerAt(root, options);
    const asked = [Result.isFailure(await run(Effect.result(issuer.registered))), Result.isFailure(await run(Effect.result(issuer.verify(accessOf("A")))))];
    fs.chmodSync(root, 0o700);
    expect({ asked, lines: logs.length }).toEqual({ asked: [true, true], lines: 1 });
  });

  test("the first switch-on takes the key that an older data folder left", async () => {
    const [older, root] = [rootOf(), rootOf()];
    const first = await issuerAt(older);
    await first.open("A");
    fs.cpSync(path.join(older, "keys"), path.join(root, "keys"), { recursive: true });
    const { issuer, run, signIn, passes } = await issuerAt(root);
    expect({ before: await run(issuer.registered), files: registrationFiles(root).filter((name) => !name.startsWith("keys")) }).toEqual({ before: [], files: [] });
    await run(Effect.andThen(issuer.provisioned, issuer.bind(binding)));
    await signIn("A");
    expect({ passes: await passes(accessOf("A")), kept: fs.readFileSync(keyOf(root)).equals(fs.readFileSync(keyOf(older))), marker: fs.existsSync(registrationsMarker(root)) }).toEqual({ passes: true, kept: true, marker: true });
  });

  for (const cut of ["before", "after"] as const)
    test(`a stop ${cut} the database of the first switch-on leaves a folder that the next one opens`, async () => {
      const root = rootOf();
      const { place } = platformAt(root);
      const made = place.stores.created.registrations;
      const stopped: typeof made = (file) => Effect.andThen(cut === "before" ? Effect.void : made(file), Effect.die(new Error("The engine stopped here.")));
      const scope = Scope.makeUnsafe();
      onEnd(() => Effect.runPromise(Scope.close(scope, Exit.void)));
      const cutPlace = { ...place, stores: { ...place.stores, created: { ...place.stores.created, registrations: stopped } } };
      const first = await Effect.runPromise(makeIssuer(cutPlace, Layer.build(place.journalServices)).pipe(Scope.provide(scope)));
      expect(Exit.isFailure(await Effect.runPromiseExit(first.provisioned))).toBe(true);
      expect({ database: fs.existsSync(registrationsFile(root)), marker: fs.existsSync(registrationsMarker(root)) }).toEqual({ database: cut === "after", marker: false });
      const next = await issuerAt(root);
      expect({ logs: next.logs, marker: fs.existsSync(registrationsMarker(root)) }).toEqual({ logs: [], marker: cut === "after" });
      await next.open("A");
      expect({ passes: await next.passes(accessOf("A")), marker: fs.existsSync(registrationsMarker(root)) }).toEqual({ passes: true, marker: true });
    });

  test("a database that is gone beside its marker is missing, no new file is made, and no bearer is current", async () => {
    const root = rootOf();
    const first = await issuerAt(root);
    await first.open("A");
    const bearer = Option.getOrThrow(await first.run(first.issuer.verify(accessOf("A"))));
    await first.stop();
    lost(root);
    const { issuer, run, logs } = await issuerAt(root);
    const asked = {
      list: await refusalOf(run(Effect.result(issuer.registered))),
      verify: await refusalOf(run(Effect.result(issuer.verify(accessOf("A"))))),
      switchOn: await refusalOf(run(Effect.result(issuer.provisioned))),
    };
    expect({ ...asked, standing: issuer.standingOf(bearer), database: fs.existsSync(registrationsFile(root)), lines: logs.length, told: logs[0]?.includes("StoreMissing (store_missing): registrations") }).toEqual({ list: "StoreMissing", verify: "StoreMissing", switchOn: "StoreMissing", standing: "unknown", database: false, lines: 1, told: true });
  });

  const losses = {
    KeyMissing: (root: string) => fs.rmSync(keyOf(root)),
    KeyRejected: (root: string) => fs.writeFileSync(keyOf(root), new Uint8Array(32).fill(7)),
    Damaged: (root: string) => fs.writeFileSync(registrationsFile(root), ""),
  };

  for (const [reason, lose] of Object.entries(losses))
    test(`a store that opens with ${reason} stays closed and keeps its file as it is`, async () => {
      const root = rootOf();
      const first = await issuerAt(root);
      await first.open("A");
      await first.stop();
      lose(root);
      const before = fs.readFileSync(registrationsFile(root));
      const { issuer, run, keyLookups } = await issuerAt(root);
      const looked = keyLookups();
      const list = await refusalOf(run(Effect.result(issuer.registered)));
      const again = keyLookups() - looked;
      expect({ asked: [list, await refusalOf(run(Effect.result(issuer.provisioned)))], again, kept: fs.readFileSync(registrationsFile(root)).equals(before) }).toEqual({ asked: [reason, reason], again: 0, kept: true });
    });

  test("registrations, tokens and grants outlive a restart", async () => {
    const root = rootOf();
    const time = moving();
    const first = await issuerAt(root, {}, time);
    await first.open("A", "B");
    const before = await first.run(first.issuer.registered);
    await first.stop();
    const next = await issuerAt(root, {}, time);
    await next.bind();
    expect({ held: await next.run(next.issuer.registered), passes: await next.passes(accessOf("B")), logs: next.logs }).toEqual({ held: before, passes: true, logs: [] });
  });
});

describe("one step for the store and its memory", () => {
  test("a client that disconnects at the commit of its revocation leaves no current bearer and no open listen", async () => {
    let fiber: Fiber.Fiber<unknown, unknown> | undefined;
    const { issuer, open, run, watch } = await issuerAt(rootOf(), { executed: (_, statement) => void (statement === "COMMIT" && fiber?.interruptUnsafe()) });
    await open("A");
    const bearer = Option.getOrThrow(await run(issuer.verify(accessOf("A"))));
    const route = await openRoute({ verify: () => Effect.succeed(bearer), standingOf: issuer.standingOf });
    await watch(() => Effect.promise(() => route.endListens("A")));
    const listening = await listen(route);
    const revoking = Effect.withFiber<unknown, unknown>((self) => {
      fiber = self;
      return issuer.revoke(registrations.A, refreshOf("A"));
    });
    const exit = await Effect.runPromiseExit(revoking);
    fiber = undefined;
    expect({ interrupted: Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause), standing: issuer.standingOf(bearer) }).toEqual({ interrupted: true, standing: "ended" });
    await listening.ended();
  });

  for (const failure of ["before", "after"] as const)
    test(`a commit whose result is lost ${failure} it ran leaves the memory equal to the rows of the store`, async () => {
      const root = rootOf();
      const time = moving();
      let lose: CommitFailure | undefined;
      const { issuer, open, run, passes, watch } = await issuerAt(root, { commit: () => lose }, time);
      await open("A", "B");
      const ends: Array<AccessEnd["ended"]> = [];
      await watch(({ ended }) => Effect.sync(() => void ends.push(ended)));
      lose = failure;
      const closing = await run(Effect.result(issuer.close(registrations.A)));
      lose = undefined;
      const fresh = await issuerAt(root, {}, time);
      await fresh.bind();
      const isClosed = failure === "after";
      expect({ refusal: Result.isFailure(closing) ? closing.failure.refusal._tag : "answered", held: await run(issuer.registered), passes: await passes(accessOf("A")), ends }).toEqual({
        refusal: "OutcomeUnknown",
        held: await fresh.run(fresh.issuer.registered),
        passes: await fresh.passes(accessOf("A")),
        ends: isClosed ? ["family"] : [],
      });
      expect(await passes(accessOf("A"))).toBe(!isClosed);
    });

  test("while the store cannot be read after a change no bearer is current, and the next read that succeeds brings them back", async () => {
    let isBroken = false;
    const broken = (statement: string) => isBroken && statement.includes("FROM registration LEFT JOIN");
    const { issuer, open, run, passes } = await issuerAt(rootOf(), {
      executed: (_, statement) => {
        if (broken(statement)) throw new Error("The fixture carrier cannot read.");
      },
    });
    await open("A", "B");
    const bearer = Option.getOrThrow(await run(issuer.verify(accessOf("B"))));
    isBroken = true;
    await run(issuer.close(registrations.A));
    const during = { standing: issuer.standingOf(bearer), verify: Result.isFailure(await run(Effect.result(issuer.verify(accessOf("B"))))), list: Result.isFailure(await run(Effect.result(issuer.registered))) };
    isBroken = false;
    expect({ during, after: [await passes(accessOf("B")), issuer.standingOf(bearer), await passes(accessOf("A"))] }).toEqual({ during: { standing: "unknown", verify: true, list: true }, after: [true, "current", false] });
  });

  test("the revocation of one of two access tokens refuses the call whose body is held back, and the call of the other goes on", async () => {
    const { issuer, open, run, rotated, watch } = await issuerAt(rootOf());
    const ends: AccessEnd[] = [];
    await watch((end) => Effect.sync(() => void ends.push(end)));
    await open("A");
    await rotated("A");
    let seen = 0;
    const route = await openRoute({
      verify: ({ headers }) =>
        issuer.verify((headers.authorization ?? "").replace("Bearer ", "")).pipe(
          Effect.mapError(() => unavailable),
          Effect.flatMap(Option.match({ onNone: () => Effect.fail(unauthorized(origin)), onSome: Effect.succeed })),
          Effect.tap(() => Effect.sync(() => void (seen += 1))),
        ),
      standingOf: issuer.standingOf,
    });
    const held = (token: string) => raw(route, "tools/call", { name: "quick", arguments: {} }, { token }, 1);
    const [first, second] = [await held(accessOf("A")), await held(accessOf("A", 1))];
    await within(
      (async () => {
        while (seen < 2) await Bun.sleep(2);
      })(),
    );
    expect(await run(issuer.revoke(registrations.A, accessOf("A")))).toBe("token");
    first.finish();
    second.finish();
    expect({ revoked: await first.status(), other: await second.status(), calls: route.sides.A.calls, ends }).toEqual({ revoked: 401, other: 200, calls: ["quick"], ends: [{ registration: registrations.A, ended: "token" }] });
  });

  test("the answer of a rotation is told before a second refresh that waits enters", async () => {
    const { issuer, open, run } = await issuerAt(rootOf());
    await open("A");
    const order: string[] = [];
    const [reached, released] = [Deferred.makeUnsafe<void>(), Deferred.makeUnsafe<void>()];
    const refresh = (turn: number, held: Effect.Effect<unknown>) =>
      run(Effect.map(issuer.rotate({ registration: registrations.A, refresh: refreshOf("A"), next: secrets("A", turn) }, ({ _tag }) => Effect.andThen(held, Effect.sync(() => void order.push(`${turn} told ${_tag}`)))), ({ _tag }) => void order.push(`${turn} answered ${_tag}`)));
    const first = refresh(1, Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(released)));
    await Effect.runPromise(Deferred.await(reached));
    const second = refresh(2, Effect.void);
    await Promise.race([second, Bun.sleep(100)]);
    const during = [...order];
    Deferred.doneUnsafe(released, Exit.void);
    await within(Promise.all([first, second]));
    expect({ during, told: order.filter((line) => line.includes("told")), isToldFirst: order.indexOf("1 told Rotated") < order.indexOf("1 answered Rotated") }).toEqual({ during: [], told: ["1 told Rotated", "2 told Repeated"], isToldFirst: true });
  });
});

describe("the tokens of a family", () => {
  test("live for their hour across a rotation, and a refresh token for 30 days without use", async () => {
    const { open, later, passes, rotated, signIn, exchange, issuer, run, entry } = await issuerAt(rootOf());
    await open("A");
    later(40 * minute);
    expect((await rotated("A"))._tag).toBe("Rotated");
    later(19 * minute);
    const both = [await passes(accessOf("A")), await passes(accessOf("A", 1))];
    later(minute);
    const one = [await passes(accessOf("A")), await passes(accessOf("A", 1))];
    later(30 * day - 21 * minute);
    expect((await rotated("A", 2))._tag).toBe("Rotated");
    later(30 * day);
    expect({ both, one, late: (await rotated("A", 3))._tag }).toEqual({ both: [true, true], one: [false, true], late: "Expired" });
    const again = issuedBy(await run(issuer.start(exchange("A", { ...secrets("A", 4), family: (await entry(registrations.A))?.family, code: "secret-code-again" }))));
    expect({ generation: again.bearer.generation, passes: await passes(accessOf("A", 4)) }).toEqual({ generation: 2, passes: true });
    await signIn("B");
    expect(await passes(accessOf("B"))).toBe(true);
  });

  test("a spent refresh token changes nothing inside its minute, closes the family after it, and changes nothing once its generation ended", async () => {
    const { open, later, passes, rotated, exchange, issuer, run } = await issuerAt(rootOf());
    await open("A");
    await rotated("A");
    later(minute - 1);
    const inside = { answer: (await rotated("A", 2, 0))._tag, passes: await passes(accessOf("A", 1)) };
    later(1);
    const late = { answer: (await rotated("A", 2, 0))._tag, passes: await passes(accessOf("A", 1)) };
    issuedBy(await run(issuer.start(exchange("A", { ...secrets("A", 3), generation: 2, code: "secret-code-again" }))));
    const ended = { answers: [(await rotated("A", 4, 0))._tag, (await rotated("A", 4, 1))._tag], passes: await passes(accessOf("A", 3)) };
    expect({ inside, late, ended, unknown: (await rotated("A", 4, 9))._tag }).toEqual({ inside: { answer: "Repeated", passes: true }, late: { answer: "Reused", passes: false }, ended: { answers: ["Ended", "Ended"], passes: true }, unknown: "Unknown" });
  });

  for (const [kind, turn] of [["current", 1], ["spent", 0]] as const)
    test(`the revocation of the ${kind} refresh token ends every token of its family, and a second one changes nothing`, async () => {
      const { open, passes, rotated, issuer, run } = await issuerAt(rootOf());
      await open("A");
      await rotated("A");
      const revoked = [await run(issuer.revoke(registrations.A, refreshOf("A", turn))), await run(issuer.revoke(registrations.A, refreshOf("A", turn)))];
      expect({ revoked, passes: [await passes(accessOf("A")), await passes(accessOf("A", 1))], rotation: (await rotated("A", 2))._tag }).toEqual({ revoked: ["family", "nothing"], passes: [false, false], rotation: "Ended" });
    });

  test("a registration neither rotates nor revokes the token of another one", async () => {
    const { open, passes, issuer, run } = await issuerAt(rootOf());
    await open("A", "B");
    const rotation = await run(issuer.rotate({ registration: registrations.B, refresh: refreshOf("A"), next: secrets("B", 1) }));
    const revocations = [await run(issuer.revoke(registrations.B, refreshOf("A"))), await run(issuer.revoke(registrations.B, accessOf("A"))), await run(issuer.revoke(registrations.B, "secret-unknown"))];
    expect({ rotation: rotation._tag, revocations, passes: await passes(accessOf("A")) }).toEqual({ rotation: "Unknown", revocations: ["foreign", "foreign", "nothing"], passes: true });
  });

  test("a code gives its tokens once, also after a restart", async () => {
    const root = rootOf();
    const time = moving();
    const first = await issuerAt(root, {}, time);
    await first.open("A");
    await first.stop();
    const { issuer, run, bind, exchange, passes, later } = await issuerAt(root, {}, time);
    await bind();
    const again = await run(issuer.start(exchange("A", secrets("A", 2))));
    const receipt = Option.getOrThrow(await run(issuer.receiptOf("secret-code-A")));
    expect({ again: again._tag, bindings: receipt.bindings, registration: receipt.registration, passes: await passes(accessOf("A")) }).toEqual({ again: "Redeemed", bindings: "bindings-A", registration: registrations.A, passes: true });
    expect({ closed: await run(issuer.close(receipt.registration, receipt.family)), passes: await passes(accessOf("A")) }).toEqual({ closed: true, passes: false });
    issuedBy(await run(issuer.start(exchange("A", { ...secrets("A", 3), generation: 2, code: "secret-code-next" }))));
    expect({ closed: await run(issuer.close(receipt.registration, receipt.family)), passes: await passes(accessOf("A", 3)), stale: (await run(issuer.start(exchange("A", { ...secrets("A", 4), code: "secret-code-stale" }))))._tag }).toEqual({ closed: false, passes: true, stale: "Ended" });
    later(minute);
    expect(Option.isNone(await run(issuer.receiptOf("secret-code-A")))).toBe(true);
  });
});

describe("a new sign-in while a family lives", () => {
  for (const [when, waited] of [["right after its tokens were lost", 0], ["29 days later", 29 * day]] as const)
    test(`${when} replaces the family and ends its access`, async () => {
      const { issuer, run, open, later, exchange, entry, passes, rotated, ends } = await issuerAt(rootOf());
      await open("A");
      const heard = await ends();
      later(waited);
      const old = await entry(registrations.A);
      const next = issuedBy(await run(issuer.start(exchange("A", { ...secrets("A", 1), family: old?.family, code: "secret-code-next" }))));
      const former = { passes: await passes(accessOf("A")), rotation: (await rotated("A", 2, 0))._tag };
      expect({ former, heard, isNew: next.bearer.family !== old?.family, passes: await passes(accessOf("A", 1)), rotation: (await rotated("A", 2))._tag }).toEqual({ former: { passes: false, rotation: "Ended" }, heard: [{ registration: registrations.A, ended: "family" }], isNew: true, passes: true, rotation: "Rotated" });
    });

  for (const [codes, hasFamily] of [["two first codes", false], ["two codes of one living family", true]] as const)
    test(`${codes} that are redeemed at once give one sign-in`, async () => {
      const { issuer, run, open, register, exchange, entry, passes } = await issuerAt(rootOf());
      await open(...(hasFamily ? (["A"] as const) : []));
      if (!hasFamily) await run(register("A"));
      const family = (await entry(registrations.A))?.family;
      const redeem = (turn: number) => issuer.start(exchange("A", { ...secrets("A", turn), family, code: `secret-code-${turn}` }));
      const answers = await run(Effect.all([redeem(1), redeem(2)], { concurrency: "unbounded" }));
      const passing = [await passes(accessOf("A", 1)), await passes(accessOf("A", 2))];
      expect({ answers: answers.map(({ _tag }) => _tag).toSorted(), passing: passing.filter(Boolean).length }).toEqual({ answers: ["Ended", "Started"], passing: 1 });
    });

  test("refuses a first code once the family of another one ended", async () => {
    const { issuer, run, open, register, exchange, passes } = await issuerAt(rootOf());
    await open();
    await run(register("A"));
    const redeemed = async (turn: number) => (await run(issuer.start(exchange("A", { ...secrets("A", turn), code: `secret-code-${turn}` }))))._tag;
    const first = await redeemed(1);
    const revoked = await run(issuer.revoke(registrations.A, refreshOf("A", 1)));
    expect({ first, revoked, second: await redeemed(2), passes: await passes(accessOf("A", 2)) }).toEqual({ first: "Started", revoked: "family", second: "Ended", passes: false });
  });

  test("takes a code that a rotation followed, and an expired code leaves the family alive", async () => {
    const { issuer, run, open, exchange, entry, passes, rotated, ends, clock } = await issuerAt(rootOf());
    await open("A");
    const heard = await ends();
    const family = (await entry(registrations.A))?.family;
    await rotated("A");
    const expired = await run(issuer.start(exchange("A", { ...secrets("A", 2), family, code: "secret-code-late", codeUntil: clock.currentTimeMillisUnsafe() })));
    const kept = { answer: expired._tag, passes: await passes(accessOf("A", 1)), heard: [...heard], family: (await entry(registrations.A))?.family === family };
    const next = await run(issuer.start(exchange("A", { ...secrets("A", 3), family, code: "secret-code-next" })));
    expect({ kept, next: next._tag, passes: await passes(accessOf("A", 3)) }).toEqual({ kept: { answer: "Ended", passes: true, heard: [], family: true }, next: "Started", passes: true });
  });
});

describe("the owner of this process", () => {
  const other = { ...binding, node: "secret-other-node" };

  for (const first of ["verify", "rotation", "list"] as const)
    test(`that changed while the engine was off is compared at the first ${first} after the unlock`, async () => {
      const root = rootOf();
      const time = moving();
      const before = await issuerAt(root, {}, time);
      await before.open("A");
      await before.stop();
      let isLocked = true;
      const { issuer, run, bind, passes, rotated, entry } = await issuerAt(root, { unavailable: ({ purpose }) => purpose === "issuer" && isLocked, cause: "ItemLocked" }, time);
      await expect(bind(other)).rejects.toBeInstanceOf(IssuerUnavailable);
      isLocked = false;
      const asks: Readonly<Record<typeof first, () => Promise<unknown>>> = { verify: () => passes(accessOf("A")), rotation: async () => (await rotated("A"))._tag, list: async () => (await run(issuer.registered)).map(({ fenced }) => fenced) };
      expect({ first: await asks[first](), passes: await passes(accessOf("A")), rotation: (await rotated("A"))._tag, isFenced: (await entry(registrations.A))?.fenced }).toEqual({ first: { verify: false, rotation: "Ended", list: [true] }[first], passes: false, rotation: "Ended", isFenced: true });
      await bind();
      expect(await passes(accessOf("A"))).toBe(false);
    });

  for (const field of ["device", "node", "user", "login", "issuer", "resource"] as const)
    test(`closes the registrations when its ${field} alone changed`, async () => {
      const { open, bind, passes, entry } = await issuerAt(rootOf());
      await open("A");
      expect({ changed: await bind({ ...binding, [field]: "secret-changed" }), passes: await passes(accessOf("A")), isFenced: (await entry(registrations.A))?.fenced }).toEqual({ changed: true, passes: false, isFenced: true });
    });

  test("that changed is compared when the route is switched on after the unlock", async () => {
    const root = rootOf();
    const before = await issuerAt(root);
    await before.open("A");
    await before.stop();
    let isLocked = true;
    const { issuer, run, bind } = await issuerAt(root, { unavailable: ({ purpose }) => purpose === "issuer" && isLocked, cause: "ItemLocked" });
    await expect(bind(other)).rejects.toBeInstanceOf(IssuerUnavailable);
    isLocked = false;
    await run(issuer.provisioned);
    expect((await run(issuer.registered)).map(({ fenced }) => fenced)).toEqual([true]);
  });

  test("is needed for each request of a client, and the owner's own actions work without it", async () => {
    const root = rootOf();
    const time = moving();
    const first = await issuerAt(root, {}, time);
    await first.open("A", "B");
    const bearer = Option.getOrThrow(await first.run(first.issuer.verify(accessOf("A"))));
    await first.stop();
    const { issuer, run, bind, exchange, passes } = await issuerAt(root, {}, time);
    const requests: ReadonlyArray<Effect.Effect<unknown, IssuerUnavailable | RegistrationsFull>> = [
      issuer.verify(accessOf("A")),
      issuer.rotate({ registration: registrations.A, refresh: refreshOf("A"), next: secrets("A", 1) }),
      issuer.start(exchange("A", { ...secrets("A", 2), code: "secret-code-next" })),
      issuer.revoke(registrations.A, refreshOf("A")),
      issuer.receiptOf("secret-code-A"),
      issuer.register({ clientId: "secret-client-new", name: "secret-name-new", redirects: [] }),
    ];
    const answered = await run(Effect.forEach(requests, (request) => Effect.map(Effect.result(request), Result.isSuccess)));
    const own = {
      list: (await run(issuer.registered)).length,
      grant: Option.getOrThrow(await run(issuer.regrant(registrations.A, (saved) => Effect.succeed({ ...saved, newTools: "off" as const })))).rights?.grant.newTools,
      recording: Option.getOrThrow(await run(issuer.turn(registrations.A, { recording: true }))).rights?.recording,
      removed: Option.isSome(await run(issuer.remove(registrations.B))),
    };
    expect({ answered, standing: issuer.standingOf(bearer), own }).toEqual({ answered: requests.map(() => false), standing: "unknown", own: { list: 2, grant: "off", recording: true, removed: true } });
    await bind();
    expect([issuer.standingOf(bearer), await passes(accessOf("A"))]).toEqual(["current", true]);
  });

  test("leaves no bearer current when the write of another one fails, until one is compared", async () => {
    let lose: CommitFailure | undefined;
    const { issuer, open, run, bind } = await issuerAt(rootOf(), { commit: () => lose });
    await open("A");
    const bearer = Option.getOrThrow(await run(issuer.verify(accessOf("A"))));
    lose = "before";
    await expect(bind(other)).rejects.toBeInstanceOf(IssuerUnavailable);
    const during = { standing: issuer.standingOf(bearer), verify: Result.isSuccess(await run(Effect.result(issuer.verify(accessOf("A"))))) };
    lose = undefined;
    expect({ during, changed: await bind(), after: issuer.standingOf(bearer) }).toEqual({ during: { standing: "unknown", verify: false }, changed: false, after: "current" });
  });
});

describe("a changed owner", () => {
  test("ends every registration for good, also when the former owner returns, and new ones work", async () => {
    const { issuer, run, open, passes, rotated, exchange, signIn, entry, watch } = await issuerAt(rootOf());
    await open("A");
    const ends: AccessEnd[] = [];
    await watch((end) => Effect.sync(() => void ends.push(end)));
    const same = await run(issuer.bind(binding));
    const other = await run(issuer.bind({ ...binding, login: "secret-other@example.com" }));
    const back = await run(issuer.bind(binding));
    const generation = (await entry(registrations.A))?.generation ?? 0;
    const former = { passes: await passes(accessOf("A")), rotation: (await rotated("A"))._tag, exchange: (await run(issuer.start(exchange("A", { generation, code: "secret-code-new" }))))._tag };
    await signIn("B");
    expect({ changed: [same, other, back], former, ends, next: await passes(accessOf("B")) }).toEqual({ changed: [false, true, true], former: { passes: false, rotation: "Ended", exchange: "Ended" }, ends: [{ registration: registrations.A, ended: "registration" }], next: true });
  });

  test("no registration is made before an owner is bound", async () => {
    const { issuer, run, register } = await issuerAt(rootOf());
    await run(issuer.provisioned);
    expect({ made: Result.isFailure(await run(Effect.result(register("A")))), held: await run(issuer.registered) }).toEqual({ made: true, held: [] });
  });
});

test("no log line and no failure names an issuer, a client, a login or a token", async () => {
  const root = rootOf();
  let lose: CommitFailure | undefined;
  const { issuer, open, run, logs, stop, signIn, rotated, watch } = await issuerAt(root, { commit: () => lose });
  await open("A");
  const failures: string[] = [];
  const failing = async (effect: Effect.Effect<unknown, unknown>) => {
    const exit = await run(Effect.exit(effect));
    if (Exit.isSuccess(exit)) throw new Error("The change went through.");
    failures.push(Cause.pretty(exit.cause), JSON.stringify(Cause.squash(exit.cause)));
    await run(Effect.logError(exit.cause));
  };
  await failing(issuer.register({ clientId: registrations.A.clientId, name: nameOf("A"), redirects: [] }));
  lose = "after";
  await failing(issuer.revoke(registrations.A, refreshOf("A")));
  lose = undefined;
  await watch(() => Effect.die(new Error(`${origin} ${registrations.B.clientId}`)));
  await signIn("B");
  await run(issuer.close(registrations.B));
  await rotated("A");
  await stop();
  lost(root);
  const next = await issuerAt(root);
  await failing(next.issuer.registered);
  const lines = [...logs, ...next.logs];
  expect({ lines: lines.length, named: [...lines, ...failures].filter((line) => /secret-/u.test(line)) }).toEqual({ lines: 5, named: [] });
});

test("the store holds the digests of tokens and codes in place of them", async () => {
  const root = rootOf();
  const { run, open, exchange, stop } = await issuerAt(root);
  await open("A");
  await stop();
  const rows = JSON.stringify(await run(storedIn(root)));
  const { access, refresh, code } = exchange("A");
  expect({ plain: [access, refresh, code].filter((secret) => rows.includes(secret)), digests: [access, refresh, code].filter((secret) => rows.includes(createHash("sha256").update(secret).digest("base64url"))).length }).toEqual({ plain: [], digests: 3 });
});

test("a removal leaves no row of its registration and keeps those of another one", async () => {
  const root = rootOf();
  const { issuer, run, open, rotated, stop } = await issuerAt(root);
  await open("A", "B");
  await rotated("A");
  await run(issuer.remove(registrations.A));
  await stop();
  const [, ...rows] = await run(storedIn(root));
  expect(rows.map((table) => [...new Set(table.map(({ client }) => client))])).toEqual(rows.map(() => [registrations.B.clientId]));
});

describe("the number of a grant", () => {
  const off = (saved: Grant): Grant => ({ ...saved, newTools: "off" });
  const on = (saved: Grant): Grant => ({ ...saved, newTools: "level" });
  const numberedAt = async (root: string, ...given: Parameters<typeof issuerAt> extends readonly [string, ...infer Rest] ? Rest : never) => {
    const engine = await issuerAt(root, ...given);
    const { issuer, run, entry, clock } = engine;
    const numberOf = async (registration: Registration = registrations.A): Promise<number | undefined> => (await entry(registration))?.grantGeneration;
    const regranted = async (change: (saved: Grant) => Grant, registration: Registration = registrations.A) => {
      await run(issuer.regrant(registration, (saved) => Effect.succeed(change(saved))));
      return numberOf(registration);
    };
    return { ...engine, numberOf, regranted, now: () => clock.currentTimeMillisUnsafe() };
  };

  test("rises with each change there, back and there again, also over a restart, and with a clock that is set back", async () => {
    const [root, time] = [rootOf(), moving()];
    const first = await numberedAt(root, {}, time);
    const start = first.now();
    await first.open("A");
    const before = [await first.numberOf(), await first.regranted(off), await first.regranted(on)];
    first.later(-hour);
    before.push(await first.regranted(off));
    await first.stop();
    const next = await numberedAt(root, {}, time);
    next.later(-hour);
    expect([...before, await next.numberOf(), await next.regranted(on)]).toEqual([start + 1, start + 2, start + 3, start + 4, start + 4, start + 5]);
  });

  test("stays through a use, an answer, desktop control, recording and a rotation, and through the change of another registration", async () => {
    const { issuer, run, open, now, entry, numberOf, regranted, rotated } = await numberedAt(rootOf());
    const start = now();
    await open("A", "B");
    const before = await entry(registrations.A);
    const steps = [issuer.note(registrations.A, "used"), issuer.note(registrations.A, "answered"), issuer.turn(registrations.A, { desktopControl: false }), issuer.turn(registrations.A, { recording: false }), issuer.turn(registrations.A, { recording: true })];
    const numbers = [];
    for (const step of steps) {
      await run(step);
      numbers.push(await numberOf());
    }
    await rotated("A");
    expect({ numbers, other: await regranted(off, registrations.B), after: await entry(registrations.A) }).toEqual({ numbers: steps.map(() => start + 1), other: start + 3, after: before === undefined ? undefined : { ...before, usedAt: now(), answeredAt: now() } });
  });

  const stops = [["1 before", { newTools: "level", number: 1 }], ["1 after", { newTools: "off", number: 2 }], ["2 before", { newTools: "off", number: 2 }]] as const;

  const kept = async (root: string, start: number) => {
    const { entry } = await issuerAt(root);
    const held = await entry(registrations.A);
    return { newTools: held?.rights?.grant.newTools, number: (held?.grantGeneration ?? 0) - start };
  };

  test.each(stops)("belongs to the saved grant after an error at commit %s and a restart", async (stop, expected) => {
    const root = rootOf();
    let commits: number | undefined;
    const commit = (): CommitFailure | undefined => {
      if (commits === undefined) return undefined;
      commits += 1;
      return stop === `${commits} before` ? "before" : stop === `${commits} after` ? "after" : undefined;
    };
    const { issuer, run, open, now, stop: stopped } = await numberedAt(root, { commit });
    await open("A");
    commits = 0;
    const answer = Result.match(await run(Effect.result(issuer.regrant(registrations.A, (saved) => Effect.succeed(off(saved))))), { onFailure: ({ refusal }) => refusal._tag, onSuccess: () => "answered" });
    commits = undefined;
    await stopped();
    expect({ answer, kept: await kept(root, now()) }).toEqual({ answer: stop === "2 before" ? "answered" : "OutcomeUnknown", kept: expected });
  });

  test.each(stops)("belongs to the saved grant after the end of the process at commit %s", async (stop, expected) => {
    const root = rootOf();
    const { open, now, stop: stopped } = await numberedAt(root);
    await open("A");
    await stopped();
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "grant-cut.ts"), root, stop], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ stdout: stdout.trim(), stderr, kept: await kept(root, now()) }).toEqual({ stdout: stop === "2 before" ? "changed to off" : `killed at commit ${stop}`, stderr: "", kept: expected });
  });

  test("of a registration that was removed with the highest one stays below the one that it gets when it comes again", async () => {
    const { issuer, run, open, now, signIn, numberOf } = await numberedAt(rootOf());
    const start = now();
    await open("A", "B");
    const before = await numberOf(registrations.B);
    await run(issuer.remove(registrations.B));
    const removed = await numberOf(registrations.B);
    await signIn("B", { code: "secret-code-again" });
    expect({ before, removed, again: await numberOf(registrations.B) }).toEqual({ before: start + 2, removed: undefined, again: start + 4 });
  });

  test("rises with each end of a sign-in, whose exceptions stay, and stays when the registration signs in after it", async () => {
    const { issuer, run, open, now, entry, exchange, regranted } = await numberedAt(rootOf());
    const start = now();
    await open("A");
    const excepted = (saved: Grant): Grant => ({ ...saved, entries: [{ kind: "account", account: "a", integration: "site", level: "read", exceptions: ["site_send"] }] });
    const granted = excepted(freshGrant(tailscale(registrations.A)));
    await regranted(excepted);
    const seen = async (): Promise<ReadonlyArray<unknown>> => {
      const held = await entry(registrations.A);
      return [held?.rights?.grant, held?.grantGeneration];
    };
    const signedIn = async (turn: number, generation: number) => issuedBy(await run(issuer.start(exchange("A", { ...secrets("A", turn), generation, family: (await entry(registrations.A))?.family, code: `secret-code-${turn}` }))));
    const numbers = [await seen()];
    await run(issuer.close(registrations.A));
    numbers.push(await seen());
    await signedIn(1, 2);
    numbers.push(await seen());
    await signedIn(2, 2);
    numbers.push(await seen());
    await run(issuer.revoke(registrations.A, refreshOf("A", 2)));
    numbers.push(await seen());
    expect(numbers).toEqual([start + 2, start + 3, start + 3, start + 4, start + 5].map((number) => [granted, number]));
  });

  test("rises for each of three signed-in registrations when the owner changes", async () => {
    const { issuer, run, open, bind, now, exchange, numberOf } = await numberedAt(rootOf());
    const start = now();
    await open("A", "B");
    const third = await run(issuer.register({ clientId: "secret-client-CCCCCCCC", name: "secret-name-C", redirects: [] }));
    issuedBy(await run(issuer.start(exchange("A", { registration: third, access: "secret-token-C", refresh: "secret-refresh-C", code: "secret-code-C" }))));
    const numbers = () => Promise.all([registrations.A, registrations.B, third].map(numberOf));
    const before = await numbers();
    await bind({ ...binding, node: "secret-other-node" });
    expect({ before, after: (await numbers()).toSorted(), fenced: (await run(issuer.registered)).map(({ fenced }) => fenced) }).toEqual({ before: [start + 1, start + 2, start + 3], after: [start + 4, start + 5, start + 6], fenced: [true, true, true] });
  });

  test("starts at the present time in a store of the former version, whose grants stay and may record from now on, and goes on by one", async () => {
    const root = rootOf();
    const { "1_issuer": tables, "2_renewal": renewal } = issuerMigrations;
    const grants = { A: { ...freshGrant(tailscale(registrations.A)), newTools: "off" as const, known: ["site_send"] }, B: freshGrant(tailscale(registrations.B)) };
    const former = Effect.gen(function* () {
      const key = yield* keyFor({ purpose: "issuer", account: "registrations", generation: "0" }, "fresh");
      yield* create({
        path: registrationsFile(root),
        key,
        identity: "registrations",
        migrations: { "1_issuer": tables, "2_renewal": renewal },
        prepared: (sql) =>
          Effect.gen(function* () {
            const { device, node, user, login, issuer, resource } = binding;
            yield* sql`INSERT INTO owner_binding (id, device, node, user, login, issuer, resource) VALUES (1, ${device}, ${node}, ${user}, ${login}, ${issuer}, ${resource})`;
            for (const name of ["A", "B"] as const) {
              yield* sql`INSERT INTO registration (client, issuer, name, redirects, generation, family, signed_in_at, fenced, registered_at) VALUES (${registrations[name].clientId}, ${issuer}, ${nameOf(name)}, '[]', 1, ${`family-${name}`}, 1, 0, 1)`;
              yield* sql`INSERT INTO registration_grant (client, value, desktop_control, recording) VALUES (${registrations[name].clientId}, ${JSON.stringify(grants[name])}, 0, 0)`;
            }
            yield* sql`INSERT INTO registration (client, issuer, name, redirects, generation, fenced, registered_at) VALUES ('former', ${issuer}, 'former', '[]', 1, 1, 1)`;
            yield* sql`INSERT INTO registration_grant (client, value, desktop_control, recording) VALUES ('former', ${JSON.stringify(grants.B)}, 0, 0)`;
          }),
      });
    });
    await Effect.runPromise(former.pipe(Effect.scoped, Effect.provide(servicesAt(root))));
    fs.writeFileSync(registrationsMarker(root), "");
    const { issuer, run, now, regranted, logs } = await numberedAt(root);
    const held = Result.match(await run(Effect.result(issuer.registered)), { onFailure: ({ refusal }): unknown => refusal._tag, onSuccess: (entries): unknown => Object.fromEntries(entries.map(({ registration, rights, grantGeneration }) => [registration.clientId, [rights, grantGeneration]])) });
    expect({ held, logs }).toEqual({ held: { [registrations.A.clientId]: [{ grant: grants.A, desktopControl: false, recording: true }, now()], [registrations.B.clientId]: [{ grant: grants.B, desktopControl: false, recording: true }, now()], former: [{ grant: grants.B, desktopControl: false, recording: false }, now()] }, logs: [] });
    expect(await regranted(on)).toBe(now() + 1);
  });

  test("starts above every earlier one in the store that a renewal makes", async () => {
    const [root, time] = [rootOf(), moving()];
    const first = await numberedAt(root, {}, time);
    await first.open("A");
    for (let turn = 0; turn < 20; turn += 1) await first.regranted(turn % 2 === 0 ? off : on);
    const highest = (await first.numberOf()) ?? Infinity;
    await first.stop();
    fs.rmSync(keyOf(root));
    time.later(minute);
    const next = await numberedAt(root, {}, time);
    await next.run(next.issuer.stored.renew);
    await next.bind();
    await next.signIn("B");
    const number = (await next.numberOf(registrations.B)) ?? 0;
    expect({ number, isAbove: number > highest }).toEqual({ number: next.now() + 1, isAbove: true });
  });
});
