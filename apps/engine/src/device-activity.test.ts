import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { type AttemptedBy, DeviceAttempts, isListedAttempt } from "@ownmcp.dev/contracts/device-activity";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Clock, Deferred, Effect, Fiber, Layer, Logger, Result, Schema } from "effect";
import { type Client, connected } from "../test/actions-client.ts";
import { layerNoPlatform } from "../test/admission-seams.ts";
import { heldClock } from "../test/connect-engine.ts";
import { scratch } from "../test/harness.ts";
import { actionTools, layerActionsFor } from "./actions.ts";
import { attemptsPerCaller, DeviceActivity, layerDeviceActivity, observedOrRefused } from "./device-activity.ts";
import { type ActionCaller, actingAs, owner } from "./profiles.ts";

const command: AttemptedBy = { kind: "owner", face: "command" };

const assistant = (profile: string): AttemptedBy => ({ kind: "assistant", profile });

const fresh = () => path.join(scratch("device-activity"), "activity.json");

const opened = <A, E>(file: string, use: (activity: DeviceActivity) => Effect.Effect<A, E>, clock = heldClock(1_000).clock) => {
  const warnings: unknown[] = [];
  const logger = Logger.layer([Logger.make(({ message }) => void warnings.push(message))]);
  return Effect.runPromise(Effect.flatMap(DeviceActivity, use).pipe(Effect.provide(layerDeviceActivity(file).pipe(Layer.provideMerge(logger))), Effect.provideService(Clock.Clock, clock))).then((value) => ({ value, warnings: warnings.length }));
};

const autostart = (activity: DeviceActivity, by: AttemptedBy, wanted: boolean, change: Effect.Effect<boolean, CatalogError>) =>
  activity.recorded(by, change, observedOrRefused, (outcome) => ({ action: "settings set", target: "autostart", wanted, outcome }));

const shown = (activity: DeviceActivity) => Effect.map(activity.attempts, (attempts) => attempts.filter(isListedAttempt).map(({ by, outcome, ...rest }) => ({ by, wanted: "wanted" in rest && rest.wanted, outcome })));

const observed = (value: boolean) => ({ kind: "observed" as const, value });

describe("the record of device changes", () => {
  test("keeps every attempt across a restart, newest first by its start, in a file for the user alone", async () => {
    const file = fresh();
    const before = await opened(file, (activity) =>
      Effect.gen(function* () {
        const answer = yield* Deferred.make<boolean>();
        const slow = yield* Effect.forkChild(autostart(activity, command, true, Deferred.await(answer)), { startImmediately: true });
        while ((yield* activity.attempts).length === 0) yield* Effect.sleep("5 millis");
        yield* autostart(activity, assistant("work"), false, Effect.succeed(false));
        yield* Deferred.succeed(answer, true);
        yield* Fiber.join(slow);
        return yield* activity.attempts;
      }),
    );
    const after = await opened(file, (activity) => activity.attempts);
    expect({ after, order: before.value.filter(isListedAttempt).map(({ by, outcome }) => [by, outcome]), ids: new Set(before.value.map(({ id }) => id)).size, mode: process.platform === "win32" ? 0o600 : fs.statSync(file).mode & 0o777 }).toEqual({
      after: before,
      order: [
        [assistant("work"), observed(false)],
        [command, observed(true)],
      ],
      ids: 2,
      mode: 0o600,
    });
  });

  test("keeps the newest attempts of each caller, so an assistant that switches in a loop pushes out its own ones alone", async () => {
    const { value } = await opened(fresh(), (activity) =>
      Effect.gen(function* () {
        yield* autostart(activity, command, true, Effect.succeed(true));
        yield* autostart(activity, assistant("other"), true, Effect.succeed(true));
        for (const wanted of [true, ...Array.from({ length: attemptsPerCaller }, () => false)]) yield* autostart(activity, assistant("loop"), wanted, Effect.succeed(wanted));
        return yield* shown(activity);
      }),
    );
    const loop = value.filter(({ by }) => by.kind === "assistant" && by.profile === "loop");
    expect({ loop: [loop.length, loop.some(({ wanted }) => wanted)], rest: value.slice(attemptsPerCaller).map(({ by }) => by) }).toEqual({ loop: [100, false], rest: [assistant("other"), command] });
  });

  test("keeps the newest first sign-ins of all registrations together, and a registration in a loop pushes none of them out", async () => {
    const issuer = "https://studio.tail1234.ts.net";
    const clientIdOf = (number: number) => String(number).padStart(22, "0");
    const { value } = await opened(fresh(), (activity) =>
      Effect.gen(function* () {
        for (let number = 0; number <= attemptsPerCaller; number += 1) {
          const clientId = clientIdOf(number);
          yield* activity.noted({ kind: "registration", issuer, clientId }, { action: "first sign-in", target: { clientId, name: "Claude" }, outcome: { kind: "signed_in" } });
        }
        const looping: AttemptedBy = { kind: "registration", issuer, clientId: clientIdOf(1) };
        for (let turn = 0; turn <= attemptsPerCaller; turn += 1) yield* autostart(activity, looping, true, Effect.succeed(true));
        return yield* activity.attempts;
      }),
    );
    const signIns = value.filter(isListedAttempt).flatMap((attempt) => (attempt.action === "first sign-in" ? [attempt.target.clientId] : []));
    expect(signIns).toEqual(Array.from({ length: attemptsPerCaller }, (_, at) => clientIdOf(attemptsPerCaller - at)));
  });

  test("keeps the newest attempts of each registration, so one in a loop pushes out neither those of the owner nor those of another registration", async () => {
    const registration = (letter: string): AttemptedBy => ({ kind: "registration", issuer: "https://studio.tail1234.ts.net", clientId: letter.repeat(22) });
    const { value } = await opened(fresh(), (activity) =>
      Effect.gen(function* () {
        yield* autostart(activity, command, true, Effect.succeed(true));
        yield* autostart(activity, registration("B"), true, Effect.succeed(true));
        for (const wanted of [true, ...Array.from({ length: attemptsPerCaller }, () => false)]) yield* autostart(activity, registration("A"), wanted, Effect.succeed(wanted));
        return yield* shown(activity);
      }),
    );
    const loop = value.slice(0, attemptsPerCaller);
    expect({ loop: loop.filter(({ by, wanted }) => Bun.deepEquals(by, registration("A")) && !wanted).length, rest: value.slice(attemptsPerCaller).map(({ by }) => by) }).toEqual({ loop: attemptsPerCaller, rest: [registration("B"), command] });
  });

  test("a record that cannot be written changes the setting, answers the caller and warns", async () => {
    const folder = path.join(scratch("device-activity"), "folder");
    const asked: boolean[] = [];
    const change = Effect.sync(() => {
      asked.push(false);
      return false;
    });
    const { value, warnings } = await opened(path.join(folder, "activity.json"), (activity) => {
      fs.writeFileSync(folder, "");
      return Effect.all({ answer: autostart(activity, command, false, change), attempts: shown(activity) });
    });
    expect({ value, asked, warnings }).toEqual({ value: { answer: false, attempts: [{ by: command, wanted: false, outcome: observed(false) }] }, asked: [false], warnings: 2 });
  });

  test("holds each of many attempts at the same time, in memory and in the file", async () => {
    const file = fresh();
    const before = await opened(file, (activity) =>
      Effect.andThen(Effect.all(Array.from({ length: 40 }, (_, index) => autostart(activity, command, index % 2 === 0, Effect.succeed(true))), { concurrency: "unbounded" }), activity.attempts),
    );
    const after = await opened(file, (activity) => activity.attempts);
    expect({ after, length: before.value.length, warnings: before.warnings }).toEqual({ after: before, length: 40, warnings: 0 });
  });

  test.skipIf(process.platform === "win32")("a write of the record that hangs delays the setting by its deadline alone, in the call that waits for it and in the next one", async () => {
    const file = fresh();
    const { value, warnings } = await opened(file, (activity) =>
      Effect.gen(function* () {
        const staged = `${file}.${process.pid}.tmp`;
        Bun.spawnSync(["mkfifo", staged]);
        const asked: boolean[] = [];
        const set = (wanted: boolean) => Effect.uninterruptible(autostart(activity, command, wanted, Effect.sync(() => (asked.push(wanted), wanted))));
        const calls = yield* Effect.forkChild(Effect.all([set(true), set(false)]));
        yield* Effect.sleep("6 seconds");
        const during = [...asked];
        yield* Effect.promise(() => fs.promises.readFile(staged));
        yield* Fiber.join(calls);
        yield* set(true);
        return during;
      }),
      Clock.Clock.defaultValue(),
    );
    expect({ value, warned: warnings > 0 }).toEqual({ value: [true, false], warned: true });
  });

  test("keeps an entry that a newer version wrote whole in the file, and shows what every entry has", async () => {
    const file = fresh();
    const at = "2027-02-01T08:00:00.000Z";
    const renamed = { id: "n-1", at, by: { kind: "owner", face: "interface" }, action: "account rename", target: "alex", wanted: { label: "Work" }, outcome: { kind: "renamed" } };
    const themed = { id: "n-2", at, by: { kind: "owner", face: null }, action: "settings set", target: "theme", wanted: true, outcome: { kind: "observed", value: true }, before: "light" };
    fs.writeFileSync(file, JSON.stringify({ attempts: [renamed, themed] }));
    const { value, warnings } = await opened(file, (activity) => Effect.andThen(autostart(activity, command, true, Effect.succeed(true)), activity.attempts));
    const read = await opened(file, (activity) => activity.attempts);
    const answered: unknown = Schema.encodeSync(DeviceAttempts)({ attempts: value.slice(1) });
    const { target: _target, wanted: _wanted, outcome: _outcome, ...known } = renamed;
    const { before: _before, ...set } = themed;
    expect({ answered, warnings, stored: JSON.parse(fs.readFileSync(file, "utf8")).attempts.slice(1), read: read.value }).toEqual({ answered: { attempts: [known, set] }, warnings: 0, stored: [renamed, themed], read: value });
  });

  test("shows a change from a face it does not know, and leaves out an entry it cannot read, which stays at its place in the file", async () => {
    const file = fresh();
    const entry = (id: string, by: object) => ({ id, at: "2027-02-01T08:00:00.000Z", by, action: "settings set", target: "autostart", wanted: true, outcome: { kind: "observed", value: true } });
    const [extension, unreadable, known] = [entry("n-1", { kind: "owner", face: "extension" }), entry("n-2", { kind: "phone", name: "Pixel" }), entry("n-3", { kind: "owner", face: "command" })];
    fs.writeFileSync(file, JSON.stringify({ attempts: [extension, unreadable, known] }));
    const { value, warnings } = await opened(file, (activity) => Effect.andThen(autostart(activity, command, true, Effect.succeed(true)), activity.attempts));
    const answered: unknown = Schema.encodeSync(DeviceAttempts)({ attempts: value.slice(1) });
    const read = await opened(file, (activity) => activity.attempts);
    expect({ answered, warnings, stored: JSON.parse(fs.readFileSync(file, "utf8")).attempts.slice(1), read: read.value }).toEqual({ answered: { attempts: [extension, known] }, warnings: 1, stored: [extension, unreadable, known], read: value });
  });

  test("a damaged record starts empty with one warning, and the next attempt is kept", async () => {
    const file = fresh();
    fs.writeFileSync(file, '{"attempts":[{"id":');
    const first = await opened(file, (activity) => Effect.tap(activity.attempts, () => autostart(activity, command, true, Effect.succeed(true))));
    const second = await opened(file, shown);
    expect({ first, second }).toEqual({ first: { value: [], warnings: 1 }, second: { value: [{ by: command, wanted: true, outcome: observed(true) }], warnings: 0 } });
  });
});

const answeredAs = <A>(principal: ActionCaller, ask: (client: Client) => Effect.Effect<A>) =>
  Effect.runPromise(
    Effect.scoped(Effect.flatMap(connected, ask)).pipe(Effect.provide(layerActionsFor(principal).pipe(Layer.provide(Layer.merge(layerNoPlatform, layerDeviceActivity(fresh())))))),
  );

const tagOf = <A>(result: Result.Result<A, { readonly _tag: string }>) => (Result.isFailure(result) ? result.failure._tag : "answered");

test("activity device answers the owner, it and activity writes refuse a profile with GrantDenied, and neither is an MCP tool", async () => {
  const mine = await answeredAs(owner, (client) => Effect.result(client["activity device"]({})));
  const theirs = await answeredAs(actingAs("default"), (client) => Effect.all([Effect.map(Effect.result(client["activity device"]({})), tagOf), Effect.map(Effect.result(client["activity writes"]({})), tagOf)]));
  const tools = await Effect.runPromise(Effect.provide(actionTools, layerNoPlatform));
  expect({ mine: Result.getOrThrow(mine), theirs, listed: tools.map((tool) => tool.definition.name).filter((name) => name.startsWith("ownmcp_activity_")) }).toEqual({
    mine: { attempts: [], registrations: [] },
    theirs: ["GrantDenied", "GrantDenied"],
    listed: ["ownmcp_activity_list"],
  });
});
