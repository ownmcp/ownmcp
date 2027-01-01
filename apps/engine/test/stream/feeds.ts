import fs from "node:fs";
import path from "node:path";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { FeedChange, FeedEntity, FeedRead } from "@ownmcp.dev/contracts/feed";
import type { Grant } from "@ownmcp.dev/contracts/grant";
import type { CompiledRecipe } from "@ownmcp.dev/format/document";
import { answerDigest } from "@ownmcp.dev/format/registry";
import type { Batch, Change } from "@ownmcp.dev/mirror/changelog";
import type { Lifetime } from "@ownmcp.dev/mirror/lifetime";
import { Context, Effect, Layer, Result, SubscriptionRef } from "effect";
import { AccountSource, inventory, Recipes } from "../../src/accounts.ts";
import { installationIn } from "../../src/clients/installation.ts";
import { Mirror } from "../../src/daemon.ts";
import { platformOf } from "../../src/engine.ts";
import { Feeds } from "../../src/events/feed.ts";
import { InstalledBridges, type Provider } from "../../src/offered.ts";
import { makeGrantAuthority } from "../../src/grant-generation.ts";
import { type ActionCaller, actingAs, freshGrant, owner, Profiles, stdio, tailscale } from "../../src/profiles.ts";
import { Registrations } from "../../src/registrations.ts";
import { IssuerStore } from "../../src/tailscale-route/issuer/issuer.ts";
import { noEdit } from "../grants.ts";
import { scratch } from "../harness.ts";
import { enrolled, enrolledOpen, enrolmentOf, fixtureLogo, type FixtureOptions, fixtureRecipe, fixtureRecipes, integration, scriptedLease, seedAccounts, sourceWith } from "../platform-engine.ts";
import { registrations } from "../tailscale-route/harness.ts";
import { issuedBy, issuerAt, moving, secrets } from "../tailscale-route/issuer.ts";

export const callers = {
  profile: { caller: actingAs("default"), principal: stdio("default") },
  registration: { caller: { _tag: "Registration", ...registrations.A }, principal: tailscale(registrations.A) },
} as const satisfies Record<string, { readonly caller: ActionCaller; readonly principal: Grant["principal"] }>;

export type Who = keyof typeof callers;

export const others = {
  profile: { caller: actingAs("work"), principal: stdio("work") },
  registration: { caller: { _tag: "Registration", ...registrations.B }, principal: tailscale(registrations.B) },
} as const satisfies Record<Who, { readonly caller: ActionCaller; readonly principal: Grant["principal"] }>;

export const ownerCaller: ActionCaller = owner;

export type Answer<A> = Result.Result<A, CatalogError>;

export const errorOf = (answer: Answer<unknown>): CatalogError => {
  if (Result.isSuccess(answer)) throw new Error(`The feed answered ${JSON.stringify(answer.success).slice(0, 400)}.`);
  return answer.failure;
};

export const refusalOf = (answer: Answer<unknown>) => (Result.isSuccess(answer) ? "answered" : answer.failure._tag);

export const answerOf = <A>(answer: Answer<A>): A => {
  if (Result.isFailure(answer)) throw new Error(`The feed refused with ${JSON.stringify(answer.failure)}.`);
  return answer.success;
};

export const lineOf = (item: FeedChange | FeedEntity) => `${item.kind}/${item.id} ${"body" in item ? item.body : "skipped" in item ? "too large" : "removed"}`;

export const linesOf = (page: FeedRead) => page.items.map(lineOf);

export const digestIn = (recipe: CompiledRecipe, id: string) => {
  const operation = recipe.operations.get(id);
  if (operation === undefined) throw new Error(`The recipe has no operation ${id}.`);
  return answerDigest(recipe, operation);
};

export const listed = (id: string, body: string, recipe = fixtureRecipe) => ({ kind: "conversation", id, scope: "conversation", arrivedAt: 0, removed: false as const, body, attribution: { author: null }, digest: digestIn(recipe, "listConversations") }) satisfies Change;

export const written = (id: string, body: string, recipe = fixtureRecipe) => ({ kind: "message", id, scope: "message", arrivedAt: 0, removed: false as const, body, attribution: { author: null }, digest: digestIn(recipe, "listMessages") }) satisfies Change;

export const without = (recipe: CompiledRecipe, ...tools: ReadonlyArray<string>) => Object.fromEntries(Object.entries(recipe.document.tools).filter(([name]) => !tools.includes(name)));

export const messageReaders = ["get_conversation", "read_conversation", "list_messages", "list_conversation_details", "read_receipt"] as const;

const template = scratch("feeds-template");

let seeding: Promise<void> | undefined;

const seededFolder = async () => {
  await (seeding ??= seedAccounts(template));
  return template;
};

export const rootOf = async () => {
  const root = scratch("feeds");
  await fs.promises.cp(await seededFolder(), root, { recursive: true });
  const profiles = ["default", "work"];
  fs.writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: profiles.map((id) => ({ id, desktopControl: false })), grants: profiles.map((id) => freshGrant(stdio(id))) }));
  return root;
};

export const feedsAt = async (given?: string, recipe = fixtureRecipe, options: FixtureOptions = {}, chats: Readonly<Record<string, Provider>> = {}) => {
  const root = given ?? (await rootOf());
  const seam = { beforeAccounts: Effect.void };
  const source = sourceWith(["a", "b"].map((account) => ({ ...enrolled(account), ...(chats[account] === undefined ? {} : { integration: chats[account].id }) })));
  const { lease } = scriptedLease(() => Effect.die(new Error("No test here reaches a site.")));
  const { promise, resolve } = Promise.withResolvers<Context.Context<Layer.Success<ReturnType<typeof platformOf>>>>();
  const store = await issuerAt(root, options, moving(), (place) =>
    Effect.gen(function* () {
      const enrolment = enrolmentOf(source, lease, new Map([...fixtureRecipes, [integration, recipe]]));
      const held = Layer.effect(AccountSource)(Effect.map(AccountSource, (accounts) => ({ ...accounts, current: Effect.andThen(Effect.suspend(() => seam.beforeAccounts), accounts.current) })));
      const engine = yield* Effect.orDie(Layer.build(platformOf(place, installationIn(root), Layer.merge(enrolment, held.pipe(Layer.provide(enrolment))), () => Effect.void).pipe(Layer.provide(Layer.succeed(InstalledBridges)(new Map(Object.values(chats).map((provider) => [provider.id, provider])))))));
      resolve(engine);
      return Context.get(engine, IssuerStore);
    }),
  );
  const context = await promise;
  await (given === undefined ? store.open("A", "B") : store.bind());

  const within = <A, E>(effect: Effect.Effect<A, E, Layer.Success<ReturnType<typeof platformOf>>>) => store.run(Effect.provideContext(effect, context));
  const feeds = Context.get(context, Feeds);

  const readOf = (caller: ActionCaller, after: string, account = "a") => Effect.result(Effect.map(feeds.read(caller, { account, after }), ({ page }) => page));
  const pageOf = (caller: ActionCaller, continuation?: string, account = "a") => Effect.result(feeds.snapshot(caller, { account, ...(continuation === undefined ? {} : { continuation }) }));
  const stored = <A, E>(use: (lifetime: Lifetime) => Effect.Effect<A, E>, account = "a") => within(Effect.flatMap(Mirror, ({ ensure }) => Effect.flatMap(ensure, ({ handles }) => handles.borrow(account, use))));
  const commit = (changes: ReadonlyArray<Change>, rest: Partial<Batch> = {}, account = "a") => stored(({ mirror }) => mirror.commit({ source: "stream", changes, ...rest }), account);

  const granted = (principal: Grant["principal"], fields: Partial<Grant>) => {
    const grant: Grant = { ...freshGrant(principal), ...fields };
    const present = Effect.provideContext(inventory, context);
    if (principal.entry === "tailscale") return Effect.flatMap(Registrations, (held) => Effect.flatMap(held.access(principal), ({ revision }) => held.save(principal, { grant, expectedRevision: revision, edit: noEdit }, present)));
    return Effect.flatMap(Profiles, (held) => Effect.flatMap(held.access(principal), ({ revision }) => held.save({ grant, expectedRevision: revision, edit: noEdit }, present)));
  };

  const ending = { program: "claude", entries: { claude: ["default"] }, withOthers: true };

  return {
    ...store,
    root,
    seam,
    context,
    within,
    feeds,
    readOf,
    pageOf,
    stored,
    commit,
    granted,
    read: (caller: ActionCaller, after: string, account?: string) => within(readOf(caller, after, account)),
    snapshot: (caller: ActionCaller, continuation?: string, account?: string) => within(pageOf(caller, continuation, account)),
    regrant: (principal: Grant["principal"], fields: Partial<Grant>) => within(granted(principal, fields)),
    install: (next: CompiledRecipe) => within(Effect.map(Recipes, ({ install }) => install(integration, { recipe: next, logo: fixtureLogo }))),
    withdraw: (former: CompiledRecipe) => within(Effect.map(Recipes, ({ withdraw }) => withdraw([former]))),
    head: (caller: ActionCaller, account = "a") => within(Effect.result(feeds.head(caller, account))),
    pause: (paused: boolean) => within(SubscriptionRef.set(source, [enrolled("a", paused), enrolled("b")])),
    disconnect: () => within(SubscriptionRef.set(source, [enrolled("b")])),
    connectOther: () => within(SubscriptionRef.set(source, [enrolledOpen("other"), enrolled("a"), enrolled("b")])),
    numberOf: (principal: Grant["principal"]) => within(Effect.flatMap(Effect.all([Profiles, Registrations]), ([profiles, held]) => Effect.map(makeGrantAuthority(profiles, held).current(principal), ({ generation }) => generation))),
    signOut: async (who: Who): Promise<void> => {
      await (who === "profile" ? within(Effect.flatMap(Profiles, ({ disconnect }) => disconnect(ending, () => Effect.void))) : store.run(store.issuer.close(registrations.A)));
    },
    signInAgain: async (who: Who): Promise<void> => {
      if (who === "profile") return within(Effect.flatMap(Profiles, ({ open }) => open("default", ending.program)));
      issuedBy(await store.run(store.issuer.start(store.exchange("A", { ...secrets("A", 1), generation: 2, code: "secret-code-again" }))));
    },
  };
};

export type FeedEngine = Awaited<ReturnType<typeof feedsAt>>;

export const closing = (exceptions: ReadonlyArray<string>): Partial<Grant> => ({ entries: [{ kind: "account", account: "a", integration, level: "readWrite", exceptions }] });

export const forBoth = async <A>(use: (who: Who) => Promise<A>): Promise<Record<Who, A>> => ({ profile: await use("profile"), registration: await use("registration") });

export const both = <A>(value: A): Record<Who, A> => ({ profile: value, registration: value });
