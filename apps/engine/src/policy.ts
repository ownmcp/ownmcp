import type { Switched } from "@ownmcp.dev/actions/registry";
import type { Grant, Principal as GrantPrincipal } from "@ownmcp.dev/contracts/grant";
import type { LookupFailure } from "@ownmcp.dev/core/attempt";
import { region } from "@ownmcp.dev/core/dispatcher";
import { type Authorities, authorize, type CurrentTool, type Fenced, grantDenied, type GrantDenied, idOf, managesAccount, owner, type Principal, profileOf, registrationOf, resourceLevel, scopeOf } from "@ownmcp.dev/core/grant";
import type { CompiledOperation, CompiledRecipe, Task } from "@ownmcp.dev/format/document";
import { answerDigest } from "@ownmcp.dev/format/registry";
import { Effect, Layer, Option, Result } from "effect";
import { inventory } from "./accounts.ts";
import { Accounts, PlatformTools, type Written, WrittenTools } from "./admission.ts";
import { AuthorityGate } from "./gate.ts";
import { GrantAuthority, makeGrantAuthority } from "./grant-generation.ts";
import { type Assistant, type Caller, closedConnection, type Connection, Profiles, stdio, tailscale } from "./profiles.ts";
import { Registrations } from "./registrations.ts";

type Granted = Exclude<Principal, { readonly _tag: "owner" }>;

export const principalFor = (caller: Caller): Result.Result<Principal, GrantDenied> => {
  switch (caller._tag) {
    case "Owner":
      return Result.succeed(owner);
    case "Profile":
      return profileOf(caller.profile);
    case "Desktop":
      return Result.succeed({ _tag: "desktop" });
    case "Registration":
      return registrationOf(caller);
    default:
      caller satisfies never;
      return Result.fail(grantDenied);
  }
};

const grantedOf = (acting: Granted): GrantPrincipal => {
  switch (acting._tag) {
    case "desktop":
      return { entry: "desktop" };
    case "profile":
      return stdio(acting.profile);
    case "registration":
      return tailscale(acting);
  }
};

const grants = Effect.gen(function* () {
  const profiles = yield* Profiles;
  const registrations = yield* Registrations;
  return (principal: GrantPrincipal): Effect.Effect<Grant> => (principal.entry === "tailscale" ? registrations.grant(principal) : profiles.grant(principal));
});

export const layerGrantAuthority = Layer.effect(GrantAuthority)(Effect.gen(function* () {
  return makeGrantAuthority(yield* Profiles, yield* Registrations);
}));

export const grantOf = (caller: Assistant): Effect.Effect<Grant> => {
  switch (caller._tag) {
    case "Profile":
      return Profiles.use(({ grant }) => grant(stdio(caller.profile)));
    case "Registration":
      return Registrations.use(({ grant }) => grant(caller));
  }
};

export const hasSwitch = (caller: Assistant, name: Switched): Effect.Effect<boolean> => {
  switch (caller._tag) {
    case "Profile":
      return Profiles.use(({ find }) => Effect.map(find(caller.profile), Option.exists((profile) => profile[name])));
    case "Registration":
      return Registrations.use(({ find }) => Effect.map(find(caller), Option.exists((entry) => entry[name])));
  }
};

const refused: Fenced = () => Effect.fail(grantDenied);

type Held = Pick<Authorities, "accounts" | "tools">;

const present = Effect.gen(function* () {
  return { accounts: yield* (yield* Accounts).current, tools: yield* (yield* PlatformTools).current } satisfies Held;
});

const everKnown = Effect.catch(
  Effect.map(inventory, ({ resources, absent, tools }): Held => ({ accounts: [...resources, ...absent], tools })),
  () => present,
);

const fencedOver = (caller: Caller, over: Effect.Effect<Held, never, Accounts | PlatformTools>) =>
  Effect.gen(function* () {
    const principal = principalFor(caller);
    if (Result.isFailure(principal)) return refused;
    const gate = yield* AuthorityGate;
    const grantFor = yield* grants;
    const held = Effect.provideContext(over, yield* Effect.context<Accounts | PlatformTools>());
    const acting = principal.success;
    if (acting._tag === "owner") return region((work) => work, Effect.map(held, (current): Authorities => ({ ...current, principal: acting })));
    const granted = grantedOf(acting);
    return region(gate.holding(granted), Effect.map(Effect.all({ grant: grantFor(granted), current: held }), ({ grant, current }): Authorities => ({ ...current, principal: acting, grant })));
  });

const owned: Connection = { open: () => true, during: () => (work) => work };

export const connectionFor = (caller: Caller): Effect.Effect<Connection> => {
  switch (caller._tag) {
    case "Owner":
    case "Desktop":
      return Effect.succeed(owned);
    case "Profile":
      return Profiles.use(({ connectionOf }) => connectionOf(caller.profile));
    case "Registration":
      return Registrations.use(({ connectionOf }) => connectionOf(caller));
    default:
      caller satisfies never;
      return Effect.succeed(closedConnection);
  }
};

export const fencedFor = (caller: Caller) => fencedOver(caller, present);

export const fencedOverKnown = (caller: Caller) => fencedOver(caller, everKnown);

const storeLocked: LookupFailure = { _tag: "StoreLocked" };

const writable = (current: Authorities) => current.accounts.map(idOf).filter((account) => !("grant" in current) || managesAccount(current.grant, current.accounts, account));

const withWritten = ({ accounts }: Held, written: ReadonlyArray<Written>): Held => ({
  accounts,
  tools: written.flatMap(({ account, tool }) => accounts.flatMap((resource): ReadonlyArray<CurrentTool> => (idOf(resource) === account ? [{ name: tool, effect: "write", integration: resource.integration }] : []))),
});

const writtenBy = (caller: Caller) =>
  Effect.gen(function* () {
    const principal = principalFor(caller);
    if (Result.isFailure(principal)) return [];
    const known = yield* fencedOverKnown(caller);
    const accounts = yield* known((current) => Effect.succeed(writable(current))).pipe(Effect.catchTag("Expired", () => Effect.fail(storeLocked)));
    return accounts.length === 0 ? [] : yield* (yield* WrittenTools)(scopeOf(principal.success), accounts);
  });

export const readingWrites = <A>(caller: Caller, read: (fenced: Fenced) => Effect.Effect<A, GrantDenied | LookupFailure>) =>
  Effect.gen(function* () {
    return yield* Effect.catchTag(read(yield* fencedOverKnown(caller)), "GrantDenied", (denied) =>
      Effect.gen(function* () {
        const written = yield* writtenBy(caller);
        if (written.length === 0) return yield* Effect.fail(denied);
        return yield* read(yield* fencedOver(caller, Effect.map(everKnown, (held) => withWritten(held, written))));
      }),
    );
  });

export type Accepted = { readonly digest: string; readonly entity: string };

export type OpenKinds = { readonly open: ReadonlyArray<string>; readonly closed: ReadonlyArray<string>; readonly accepted: ReadonlyArray<Accepted> };

type Stored = Accepted & { readonly rows: ReadonlyArray<string> };

type Answering = { readonly returned: ReadonlyMap<string, ReadonlyArray<string>>; readonly stored: ReadonlyArray<Stored> };

const answerOf = (task: Task) => {
  switch (task.kind) {
    case "single":
      return task.operation;
    case "lookupThenRead":
      return task.read;
    case "listPaged":
      return task.list;
    case "listThenDetail":
      return task.detail;
    case "tokenThenWrite":
    case "write":
    case "page":
    case "sections":
    case "press":
      return undefined;
  }
};

const rowsOf = ({ declaration: { rows = [] } }: CompiledOperation) => rows.map(({ entity }) => entity);

const answering = new WeakMap<CompiledRecipe, Answering>();

const answeringOf = (recipe: CompiledRecipe): Answering => {
  const known = answering.get(recipe);
  if (known !== undefined) return known;
  const kindsOf = (id: string | undefined) => {
    const operation = id === undefined ? undefined : recipe.operations.get(id);
    if (operation === undefined) return [];
    const { entity } = operation.declaration.output;
    return [...(entity === undefined ? [] : [entity]), ...rowsOf(operation)];
  };
  const made: Answering = {
    returned: new Map(Object.entries(recipe.document.tools).map(([name, { task }]) => [name, kindsOf(answerOf(task))])),
    stored: [...recipe.operations.values()].flatMap((operation) => {
      const { entity } = operation.declaration.output;
      return entity === undefined ? [] : [{ digest: answerDigest(recipe, operation), entity, rows: rowsOf(operation) }];
    }),
  };
  answering.set(recipe, made);
  return made;
};

const withoutHidden = (open: ReadonlySet<string>, stored: ReadonlyArray<Stored>): ReadonlySet<string> => {
  const hiding = new Set(stored.flatMap(({ entity, rows }) => (rows.some((kind) => !open.has(kind)) ? [entity] : [])));
  return open.isDisjointFrom(hiding) ? open : withoutHidden(open.difference(hiding), stored);
};

export const sees = (current: Authorities, account: string) => !("grant" in current) || current.accounts.some((resource) => idOf(resource) === account && resourceLevel(current.grant, resource) !== "none");

export const openKinds = (current: Authorities, account: string, recipe: CompiledRecipe): OpenKinds => {
  const { returned, stored } = answeringOf(recipe);
  const integrations = new Set(current.accounts.flatMap((resource) => (idOf(resource) === account ? [resource.integration] : [])));
  const reads = current.tools.filter(({ effect, integration }) => effect === "read" && integrations.has(integration));
  const kindsOf = (tools: ReadonlyArray<CurrentTool>) => new Set(tools.flatMap(({ name }) => returned.get(name) ?? []));
  const open = withoutHidden(kindsOf(reads.filter(({ name }) => Result.isSuccess(authorize(current, { tool: name, account })))), stored);
  return {
    open: [...open].toSorted(),
    closed: [...kindsOf(reads).difference(open)].toSorted(),
    accepted: stored.flatMap(({ digest, entity }) => (open.has(entity) ? [{ digest, entity }] : [])),
  };
};
