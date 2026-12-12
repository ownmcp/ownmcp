import type { CatalogError } from "@ownmcp/contracts/errors";
import type { Grant, Level, Principal as GrantPrincipal } from "@ownmcp/contracts/grant";
import type { ProfileId } from "@ownmcp/contracts/profile";
import { Result } from "effect";

export type Principal = { readonly _tag: "owner" } | { readonly _tag: "profile"; readonly profile: typeof ProfileId.Type };

export const owner: Principal = { _tag: "owner" };

export const ownerScope = "local-user/local";

export const scopeOf = (principal: Principal): string => (principal._tag === "owner" ? ownerScope : principal.profile);

export type Account = { readonly account: string; readonly integration: string };

export type Effect = "read" | "write";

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

const selected = (tools: Grant["tools"], name: string) => (tools.kind === "all" ? true : tools.kind === "named" ? tools.names.includes(name) : !tools.names.includes(name));

const entryOf = (grant: Grant, held: Account) => grant.entries.find((entry) => entry.account === held.account && entry.integration === held.integration);

const accountLevel = (grant: Grant, held: Account): Level => entryOf(grant, held)?.level ?? (grant.selection.kind === "allAccounts" ? grant.selection.defaultLevel : "none");

const levelFor = (grant: Grant, accounts: ReadonlyArray<Account>, account: string, tool: CurrentTool): Level => {
  const held = accounts.find((candidate) => candidate.account === account && candidate.integration === tool.integration);
  if (held === undefined || entryOf(grant, held)?.exceptions.includes(tool.name) === true) return "none";
  return accountLevel(grant, held);
};

export const managesAccount = (grant: Grant, accounts: ReadonlyArray<Account>, account: string) => {
  const held = accounts.filter((candidate) => candidate.account === account);
  return held.length > 0 && held.every((candidate) => accountLevel(grant, candidate) === "readWrite");
};

const permits = (level: Level, effect: Effect) => level === "readWrite" || (level === "read" && effect === "read");

export const listed = (grant: Grant, accounts: ReadonlyArray<Account>, tools: ReadonlyArray<CurrentTool>): ReadonlyArray<CurrentTool> =>
  tools.filter((tool) => selected(grant.tools, tool.name) && accounts.some(({ account }) => levelFor(grant, accounts, account, tool) !== "none"));

export const checkGrant = (grant: Grant, accounts: ReadonlyArray<Account>, tools: ReadonlyArray<CurrentTool>, call: Call): Result.Result<Authority, Unlisted | GrantDenied> => {
  const tool = listed(grant, accounts, tools).find(({ name }) => name === call.tool);
  if (tool === undefined) return Result.fail(unlisted);
  if (!permits(levelFor(grant, accounts, call.account, tool), tool.effect)) return Result.fail(grantDenied);
  return Result.succeed({ [authorized]: tool.effect, principal: grant.principal, account: call.account, integration: tool.integration, tool: tool.name });
};

export const isWrite = (authority: Authority): authority is Authority<"write"> => authority[authorized] === "write";
