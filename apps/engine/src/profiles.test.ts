import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { Grant } from "@ownmcp/contracts/grant";
import { Deferred, Effect, Fiber, Option, Result, Stream } from "effect";
import { checkGrant } from "@ownmcp/core/grant";
import { scratch } from "../test/harness.ts";
import { closedGrant, layerProfiles, Profiles, stdio } from "./profiles.ts";

const withoutGrants = {
  profiles: [
    { id: "default", label: "first-assistant", usedAt: "2026-12-01T09:30:00.000Z", desktopControl: true },
    { id: "work", desktopControl: false },
  ],
};

const storeWith = (contents: object | string) => {
  const file = path.join(scratch("profiles"), "profiles.json");
  fs.writeFileSync(file, typeof contents === "string" ? contents : JSON.stringify(contents));
  return file;
};

const opened = <A, E>(file: string, program: Effect.Effect<A, E>) => Effect.runPromise(Effect.provide(program, layerProfiles(file)));

const granted = (profile: string): Grant => ({
  principal: { entry: "stdio", profile },
  selection: { kind: "allAccounts", defaultLevel: "readWrite" },
  tools: { kind: "all" },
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
        yield* profiles.setGrant(desktop);
        yield* profiles.setGrant(granted("work"));
        return tagOf(yield* Effect.result(profiles.setGrant(granted("ghost"))));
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
    await opened(file, Effect.flatMap(Profiles, (profiles) => profiles.setGrant(granted("work"))));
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

  test("a grant for an unknown profile is refused, and a grant whose save fails leaves the held grant unchanged", async () => {
    const file = storeWith(withoutGrants);
    const answers = await opened(
      file,
      Effect.gen(function* () {
        const profiles = yield* Profiles;
        const unknown = tagOf(yield* Effect.result(profiles.setGrant(granted("ghost"))));
        fs.rmSync(file);
        fs.mkdirSync(path.join(file, "occupied"), { recursive: true });
        const unsaved = tagOf(yield* Effect.result(profiles.setGrant(granted("work"))));
        return { unknown, unsaved, held: yield* profiles.grant(stdio("work")) };
      }),
    );
    expect(answers).toEqual({ unknown: "InputInvalid", unsaved: "OutcomeUnknown", held: closedGrant(stdio("work")) });
  });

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
        yield* profiles.setGrant(granted("work"));
        return yield* Fiber.join(watching);
      }),
    );
    expect([...seen]).toEqual([closedGrant(stdio("work")), granted("work")]);
  });
});
