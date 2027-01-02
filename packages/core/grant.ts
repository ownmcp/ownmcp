import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { type Entry, type Grant, type Level, type Principal as GrantPrincipal, Registration } from "@ownmcp.dev/contracts/grant";
import { ProfileId } from "@ownmcp.dev/contracts/profile";
import { type Effect as Effectful, Result, Schema } from "effect";

declare const profiled: unique symbol;

export type ProfileScope = typeof ProfileId.Type & { readonly [profiled]: true };

type Owner = { readonly _tag: "owner" };

type Profile = { readonly _tag: "profile"; readonly profile: ProfileScope };

declare const registered: unique symbol;

type Registered = Registration & { readonly _tag: "registration"; readonly [registered]: true };

type Granted = Profile | Registered | { readonly _tag: "desktop" };

export type Principal = Owner | Granted;

export const owner: Owner = { _tag: "owner" };

export const ownerScope = "local-user/local";

export const desktopScope = "local-user/desktop";

const registrationScopes = "tailscale/";

declare const scoped: unique symbol;

export type Scope = string & { readonly [scoped]: true };

const scopeText = (principal: Principal): string => {
  switch (principal._tag) {
    case "owner":
      return ownerScope;
    case "desktop":
      return desktopScope;
    case "profile":
      return principal.profile;
    case "registration":
      return `${registrationScopes}${principal.issuer}/${principal.clientId}`;
  }
};

export const scopeOf = (principal: Principal) => scopeText(principal) as Scope;

const isRegistration = Schema.is(Registration);

export const registrationIn = (scope: string): Registration | undefined => {
  if (!scope.startsWith(registrationScopes)) return undefined;
  const end = scope.lastIndexOf("/");
  const registration = { issuer: scope.slice(registrationScopes.length, end), clientId: scope.slice(end + 1) };
  return isRegistration(registration) ? registration : undefined;
};

export type Resource = { readonly kind: "account"; readonly account: string; readonly integration: string } | { readonly kind: "connection"; readonly connection: string; readonly integration: string };

export const idOf = (resource: Resource | Entry) => (resource.kind === "account" ? resource.account : resource.connection);

export type Effect = "read" | "write";

export type Right = "provision" | "execute" | "retrieve";

export type CurrentTool = { readonly name: string; readonly effect: Effect; readonly integration: string };

export type Call = { readonly tool: string; readonly account: string };

export type Unlisted = { readonly _tag: "Unlisted" };

export type GrantDenied = Extract<CatalogError, { readonly _tag: "GrantDenied" }>;

const authorized = Symbol("ownmcp/core/Authority");

export type Authority<E extends Effect = Effect> = {
  readonly [authorized]: E;
  readonly principal: Principal;
  readonly account: string;
  readonly integration: string;
  readonly tool: string;
};

export const unlisted: Unlisted = { _tag: "Unlisted" };

export const grantDenied: GrantDenied = { _tag: "GrantDenied" };

const isProfile = Schema.is(ProfileId);

export const profileOf = (profile: string): Result.Result<Profile, GrantDenied> =>
  isProfile(profile) ? Result.succeed({ _tag: "profile", profile: profile as ProfileScope }) : Result.fail(grantDenied);

export const registrationOf = ({ issuer, clientId }: Registration): Result.Result<Registered, GrantDenied> =>
  isRegistration({ issuer, clientId }) ? Result.succeed({ _tag: "registration", issuer, clientId } as Registered) : Result.fail(grantDenied);

export const principalOf = (principal: GrantPrincipal): Result.Result<Granted, GrantDenied> => {
  switch (principal.entry) {
    case "desktop":
      return Result.succeed({ _tag: "desktop" });
    case "stdio":
      return profileOf(principal.profile);
    case "tailscale":
      return registrationOf(principal);
  }
};

export const grants = (level: Level, right: Right, effect: Effect): boolean => {
  if (level === "none" || right === "provision") return false;
  if (right === "retrieve") return true;
  return effect === "read" || level === "readWrite";
};

const entryOf = (grant: Grant, resource: Resource) => grant.entries.find((entry) => entry.kind === resource.kind && idOf(entry) === idOf(resource) && entry.integration === resource.integration);

export const resourceLevel = (grant: Grant, resource: Resource): Level =>
  entryOf(grant, resource)?.level ?? (grant.selection.kind === "allAccounts" && resource.kind === "account" ? grant.selection.defaultLevel : "none");

const covers = (grant: Grant, resource: Resource) => entryOf(grant, resource) !== undefined || (grant.selection.kind === "allAccounts" && resource.kind === "account");

const becameWrite = ({ knownReads = [] }: Grant, { name, effect }: Pick<CurrentTool, "name" | "effect">) => effect === "write" && knownReads.includes(name);

export const withoutNewWrites = (grant: Grant, tools: ReadonlyArray<CurrentTool>): Grant => {
  const changed = new Set(tools.filter((tool) => becameWrite(grant, tool)).map(({ name }) => name));
  return changed.size === 0 ? grant : { ...grant, known: grant.known.filter((name) => !changed.has(name)), knownReads: grant.knownReads?.filter((name) => !changed.has(name)) ?? [] };
};

const excepts = (grant: Grant, resource: Resource, tool: CurrentTool) => (grant.newTools === "off" && (!grant.known.includes(tool.name) || becameWrite(grant, tool))) || entryOf(grant, resource)?.exceptions.includes(tool.name) === true;

const holderOf = (grant: Grant, resources: ReadonlyArray<Resource>, id: string, tool: CurrentTool) => {
  const held = resources.filter((candidate) => idOf(candidate) === id && candidate.integration === tool.integration);
  const [only] = held;
  return only !== undefined && held.length === 1 && covers(grant, only) && !excepts(grant, only, tool) ? only : undefined;
};

const levelFor = (grant: Grant, resources: ReadonlyArray<Resource>, id: string, tool: CurrentTool): Level => {
  const holder = holderOf(grant, resources, id, tool);
  return holder === undefined ? "none" : resourceLevel(grant, holder);
};

export const managesAccount = (grant: Grant, resources: ReadonlyArray<Resource>, account: string) => {
  const held = resources.filter((candidate) => candidate.kind === "account" && candidate.account === account);
  return held.length > 0 && held.every((candidate) => resourceLevel(grant, candidate) === "readWrite");
};

export const listed = (grant: Grant, resources: ReadonlyArray<Resource>, tools: ReadonlyArray<CurrentTool>): ReadonlyArray<CurrentTool> =>
  tools.filter((tool) => resources.some((resource) => holderOf(grant, resources, idOf(resource), tool) !== undefined));

const toolFor = (tools: ReadonlyArray<CurrentTool>, resources: ReadonlyArray<Resource>, { tool, account }: Call) => {
  const named = tools.filter(({ name }) => name === tool);
  return named.find(({ integration }) => resources.some((resource) => idOf(resource) === account && resource.integration === integration)) ?? named[0];
};

export const checkGrant = (grant: Grant, resources: ReadonlyArray<Resource>, tools: ReadonlyArray<CurrentTool>, call: Call): Result.Result<Authority, Unlisted | GrantDenied> => {
  const tool = toolFor(listed(grant, resources, tools), resources, call);
  if (tool === undefined) return Result.fail(unlisted);
  if (!grants(levelFor(grant, resources, call.account, tool), "execute", tool.effect)) return Result.fail(grantDenied);
  return Result.map(principalOf(grant.principal), (principal) => ({ [authorized]: tool.effect, principal, account: call.account, integration: tool.integration, tool: tool.name }));
};

type Held = { readonly accounts: ReadonlyArray<Resource>; readonly tools: ReadonlyArray<CurrentTool> };

export type Authorities = (Held & { readonly principal: Owner }) | (Held & { readonly principal: Granted; readonly grant: Grant });

const owned = (current: Held & { readonly principal: Owner }, call: Call): Result.Result<Authority, Unlisted | GrantDenied> => {
  const tool = toolFor(current.tools, current.accounts, call);
  if (tool === undefined) return Result.fail(unlisted);
  const held = current.accounts.filter((resource) => idOf(resource) === call.account && resource.integration === tool.integration);
  return held.length === 1 ? Result.succeed({ [authorized]: tool.effect, principal: current.principal, account: call.account, integration: tool.integration, tool: tool.name }) : Result.fail(grantDenied);
};

export const authorize = (current: Authorities, call: Call): Result.Result<Authority, Unlisted | GrantDenied> => {
  if (!("grant" in current)) return owned(current, call);
  const scope = scopeOf(current.principal);
  return Result.flatMap(checkGrant(current.grant, current.accounts, current.tools, call), (authority) => (scopeOf(authority.principal) === scope ? Result.succeed(authority) : Result.fail(grantDenied)));
};

export const isWrite = (authority: Authority): authority is Authority<"write"> => authority[authorized] === "write";

export class Expired extends Schema.TaggedError<Expired>()("Expired", {}) {}

export type Fenced = <A, E, R>(work: (current: Authorities, notAfter: number) => Effectful.Effect<A, E, R>) => Effectful.Effect<A, E | GrantDenied | Expired, R>;
