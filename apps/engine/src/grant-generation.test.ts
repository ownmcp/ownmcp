import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { Grant, Principal } from "@ownmcp.dev/contracts/grant";
import { Effect, Fiber, Layer } from "effect";
import { connected } from "../test/actions-client.ts";
import { accountsOf, layerNoPlatform } from "../test/admission-seams.ts";
import { noEdit, regranted } from "../test/grants.ts";
import { scratch } from "../test/harness.ts";
import type { FixtureOptions } from "../test/platform-engine.ts";
import { absentShell } from "../test/stand-in-registry.ts";
import { closeRoutes, registrations as clients } from "../test/tailscale-route/harness.ts";
import { binding, issuedBy, issuerAt, secrets } from "../test/tailscale-route/issuer.ts";
import { layerActionsFor } from "./actions.ts";
import { type CurrentGrant, GrantAuthority, isSame, makeGrantAuthority } from "./grant-generation.ts";
import { closedGrant, freshGrant, layerProfiles, owner, Profiles, stdio, tailscale } from "./profiles.ts";
import { layerRegistrations, Registrations } from "./registrations.ts";
import { ShellControl } from "./supervised.ts";
import { IssuerStore } from "./tailscale-route/issuer/issuer.ts";

afterEach(closeRoutes);

const desktop: Principal = { entry: "desktop" };

const [work, registered] = [stdio("work"), tailscale(clients.A)];

const narrowed = (principal: Principal): Grant => ({ ...freshGrant(principal), selection: { kind: "allAccounts", defaultLevel: "read" } });

const inventory = Effect.succeed({ resources: [], tools: [], unseen: [], absent: [], uninstalled: [], erased: [] });

const engineAt = async (options: FixtureOptions = {}) => {
  const file = path.join(scratch("grant-authority"), "profiles.json");
  fs.writeFileSync(file, JSON.stringify({ profiles: ["default", "work"].map((id) => ({ id, desktopControl: true })), grants: [stdio("default"), work, desktop].map(freshGrant) }));
  const store = await issuerAt(scratch("issuer"), options);
  await store.open("A");
  const authority = Layer.effect(GrantAuthority)(Effect.gen(function* () {
    return makeGrantAuthority(yield* Profiles, yield* Registrations);
  }));
  const layer = authority.pipe(Layer.provideMerge(layerRegistrations), Layer.provideMerge(layerProfiles(file)), Layer.provide(Layer.succeed(IssuerStore)(store.issuer)), Layer.provide(accountsOf([])));
  const seen = <A, E>(program: Effect.Effect<A, E, GrantAuthority>) => store.run(Effect.provide(program, layer));
  const regrantedOn = (grant: Grant) =>
    grant.principal.entry !== "tailscale"
      ? regranted(grant)
      : Effect.flatMap(Registrations, (held) => Effect.flatMap(held.access(clients.A), ({ revision }) => held.save(clients.A, { grant, expectedRevision: revision, edit: noEdit }, inventory)));
  return { ...store, seen, regrantedOn };
};

const currentOf = (principal: Principal) => Effect.flatMap(GrantAuthority, ({ current }) => current(principal));

test.each([["the desktop", desktop], ["a profile", work], ["a registration", registered]] as const)("the grant of %s and its number change together, and the same grant after there and back is another permission", async (_, principal) => {
  const { seen, regrantedOn } = await engineAt();
  const held = await seen(
    Effect.gen(function* () {
      const read = currentOf(principal);
      const first = yield* read;
      const again = yield* read;
      yield* regrantedOn(narrowed(principal));
      const other = yield* read;
      yield* regrantedOn(freshGrant(principal));
      return { first, again, other, back: yield* read };
    }),
  );
  const number = held.first.generation ?? 0;
  const reads: ReadonlyArray<{ readonly grant: Grant; readonly generation: number | undefined }> = Object.values(held);
  expect({ reads, same: [held.again, held.other, held.back].map((next) => isSame(held.first, next)) }).toEqual({
    reads: [
      { grant: freshGrant(principal), generation: number },
      { grant: freshGrant(principal), generation: number },
      { grant: narrowed(principal), generation: number + 1 },
      { grant: freshGrant(principal), generation: number + 2 },
    ],
    same: [true, false, false],
  });
});

test("two assistants with one number are never the same permission", async () => {
  const { seen } = await engineAt();
  const [one, other] = await seen(Effect.all([currentOf(stdio("default")), currentOf(work)]));
  expect({ numbers: one.generation === other.generation, same: isSame(one, other) }).toEqual({ numbers: true, same: false });
});

test("an unknown profile and a registration that is unknown, removed, ended by another owner or in a store that cannot be read have the closed grant without a number, and that is never the same", async () => {
  const state = { isBroken: false };
  const { seen, run, issuer, bind, signIn } = await engineAt({
    executed: (_, statement) => {
      if (state.isBroken && statement.includes("FROM registration LEFT JOIN")) throw new Error("The fixture carrier cannot read.");
    },
  });
  const none = async (principal: Principal) => {
    const held = await seen(currentOf(principal));
    return { isClosed: Bun.deepEquals(held, { grant: closedGrant(principal), generation: undefined }), same: isSame(held, held) };
  };
  const answers: Record<string, unknown> = { profile: await none(stdio("ghost")), unknown: await none(tailscale(clients.B)) };
  await signIn("B");
  await run(issuer.remove(clients.B));
  answers["removed"] = await none(tailscale(clients.B));
  state.isBroken = true;
  await run(Effect.exit(issuer.close(clients.A)));
  answers["unread"] = await none(registered);
  state.isBroken = false;
  await bind({ ...binding, node: "secret-other-node" });
  answers["ended"] = await none(registered);
  const absent = { isClosed: true, same: false };
  expect(answers).toEqual({ profile: absent, unknown: absent, removed: absent, unread: absent, ended: absent });
});

test("a registration whose sign-in ended has the closed grant without a number, its kept grant is shown and changed meanwhile, and the next sign-in brings it back under a higher number", async () => {
  const { seen, run, issuer, exchange } = await engineAt();
  const excepted = (level: "none" | "read"): Grant => ({ ...freshGrant(registered), entries: [{ kind: "account", account: "a", integration: "site", level, exceptions: ["site_send"] }] });
  const saved = (grant: Grant) => run(issuer.regrant(clients.A, () => Effect.succeed(grant)));
  const read = () => seen(Effect.all({ current: currentOf(registered), access: Effect.flatMap(Registrations, ({ access }) => Effect.map(access(clients.A), ({ grant }) => grant)) }));
  await saved(excepted("read"));
  const before = await read();
  await run(issuer.close(clients.A));
  const ended = await read();
  await saved(excepted("none"));
  const changed = await read();
  issuedBy(await run(issuer.start(exchange("A", { ...secrets("A", 1), generation: 2, code: "secret-code-again" }))));
  const again = await read();
  const number = before.current.generation ?? 0;
  const none = { grant: closedGrant(registered), generation: undefined };
  const reads: ReadonlyArray<{ readonly current: { readonly grant: Grant; readonly generation: number | undefined }; readonly access: Grant }> = [before, ended, changed, again];
  expect(reads).toEqual([
    { current: { grant: excepted("read"), generation: number }, access: excepted("read") },
    { current: none, access: excepted("read") },
    { current: none, access: excepted("none") },
    { current: { grant: excepted("none"), generation: number + 2 }, access: excepted("none") },
  ]);
});

test.each([["a profile", work], ["a registration", registered]] as const)("each of 200 reads of %s gives a grant with its own number while the grant changes without a pause", async (_, principal) => {
  const { seen, regrantedOn } = await engineAt();
  const reads = await seen(
    Effect.gen(function* () {
      const taken: Array<CurrentGrant> = [yield* currentOf(principal)];
      let step = 0;
      const changing = yield* Effect.forkChild(Effect.forever(Effect.suspend(() => regrantedOn({ ...freshGrant(principal), known: [String((step += 1))] }))));
      while (taken.length <= 200 || new Set(taken.map(({ generation }) => generation)).size < 20) {
        taken.push(yield* currentOf(principal));
        yield* Effect.sleep(0);
      }
      yield* Fiber.interrupt(changing);
      return taken;
    }),
  );
  const start = reads[0]?.generation ?? 0;
  expect(reads.filter(({ grant, generation = 0 }) => Number(grant.known[0] ?? 0) !== generation - start)).toEqual([]);
});

test("client list and client access answer after there and back as they did before", async () => {
  const { seen, regrantedOn } = await engineAt();
  const shell = Layer.succeed(ShellControl)({ ...absentShell, autostart: Effect.succeed(false), updates: Effect.succeed(true) });
  const answers = Effect.gen(function* () {
    const { all } = yield* Registrations;
    return yield* Effect.scoped(
      Effect.flatMap(connected, (client) => Effect.all([client["client list"]({}), ...[work, registered].map((principal) => client["client access"]({ principal })), all])),
    ).pipe(Effect.provide(layerActionsFor(owner).pipe(Layer.provide(Layer.mergeAll(layerNoPlatform, accountsOf([]))), Layer.provideMerge(shell))));
  });
  const [before, after] = await seen(
    Effect.gen(function* () {
      const before = yield* answers;
      for (const principal of [work, registered]) yield* Effect.andThen(regrantedOn(narrowed(principal)), regrantedOn(freshGrant(principal)));
      return [before, yield* answers];
    }),
  );
  expect(after).toEqual(before);
  expect(before.length).toBe(4);
});
