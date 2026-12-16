import type { CatalogError } from "@ownmcp/contracts/errors";
import type { Entry, Grant, Level, Principal as GrantPrincipal } from "@ownmcp/contracts/grant";
import type { ProfileId } from "@ownmcp/contracts/profile";
import { Result } from "effect";

export type Principal = { readonly _tag: "owner" } | { readonly _tag: "profile"; readonly profile: typeof ProfileId.Type } | { readonly _tag: "desktop" };

export const owner: Principal = { _tag: "owner" };

export const ownerScope = "local-user/local";

export const desktopScope = "local-user/desktop";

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
  }
};

export const scopeOf = (principal: Principal) => scopeText(principal) as Scope;

export const principalOf = (principal: GrantPrincipal): Principal => (principal.entry === "desktop" ? { _tag: "desktop" } : { _tag: "profile", profile: principal.profile });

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
  readonly principal: GrantPrincipal;
  readonly account: string;
  readonly integration: string;
  readonly tool: string;
};

export const unlisted: Unlisted = { _tag: "Unlisted" };

export const grantDenied: GrantDenied = { _tag: "GrantDenied" };

export const grants = (level: Level, right: Right, effect: Effect): boolean => {
  if (level === "none" || right === "provision") return false;
  if (right === "retrieve") return true;
  return effect === "read" || level === "readWrite";
};

const selected = (tools: Grant["tools"], name: string) => (tools.kind === "all" ? true : tools.kind === "named" ? tools.names.includes(name) : !tools.names.includes(name));

const entryOf = (grant: Grant, resource: Resource) => grant.entries.find((entry) => entry.kind === resource.kind && idOf(entry) === idOf(resource) && entry.integration === resource.integration);

const resourceLevel = (grant: Grant, resource: Resource): Level =>
  entryOf(grant, resource)?.level ?? (grant.selection.kind === "allAccounts" && resource.kind === "account" ? grant.selection.defaultLevel : "none");

const levelFor = (grant: Grant, resources: ReadonlyArray<Resource>, id: string, tool: CurrentTool): Level => {
  const held = resources.filter((candidate) => idOf(candidate) === id && candidate.integration === tool.integration);
  const [only] = held;
  if (only === undefined || held.length > 1 || entryOf(grant, only)?.exceptions.includes(tool.name) === true) return "none";
  return resourceLevel(grant, only);
};

export const managesAccount = (grant: Grant, resources: ReadonlyArray<Resource>, account: string) => {
  const held = resources.filter((candidate) => candidate.kind === "account" && candidate.account === account);
  return held.length > 0 && held.every((candidate) => resourceLevel(grant, candidate) === "readWrite");
};

export const listed = (grant: Grant, resources: ReadonlyArray<Resource>, tools: ReadonlyArray<CurrentTool>): ReadonlyArray<CurrentTool> =>
  tools.filter((tool) => selected(grant.tools, tool.name) && resources.some((resource) => levelFor(grant, resources, idOf(resource), tool) !== "none"));

export const checkGrant = (grant: Grant, resources: ReadonlyArray<Resource>, tools: ReadonlyArray<CurrentTool>, call: Call): Result.Result<Authority, Unlisted | GrantDenied> => {
  const tool = listed(grant, resources, tools).find(({ name }) => name === call.tool);
  if (tool === undefined) return Result.fail(unlisted);
  if (!grants(levelFor(grant, resources, call.account, tool), "execute", tool.effect)) return Result.fail(grantDenied);
  return Result.succeed({ [authorized]: tool.effect, principal: grant.principal, account: call.account, integration: tool.integration, tool: tool.name });
};

export const isWrite = (authority: Authority): authority is Authority<"write"> => authority[authorized] === "write";
