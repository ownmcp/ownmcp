import type { CatalogError } from "@ownmcp/contracts/errors";
import { ProfileId } from "@ownmcp/contracts/profile";
import { Result, Schema } from "effect";

export const Level = Schema.Literals(["none", "read", "readWrite"]);

export type Level = typeof Level.Type;

export const Principal = Schema.Struct({ entry: Schema.Literal("stdio"), profile: ProfileId });

export type Principal = typeof Principal.Type;

const Names = Schema.Array(Schema.String);

export const Grant = Schema.Struct({
  principal: Principal,
  selection: Schema.Union([Schema.Struct({ kind: Schema.Literal("allAccounts"), defaultLevel: Level }), Schema.Struct({ kind: Schema.Literal("namedAccounts") })]),
  tools: Schema.Union([Schema.Struct({ kind: Schema.Literal("all") }), Schema.Struct({ kind: Schema.Literals(["allExcept", "named"]), names: Names })]),
  entries: Schema.Array(Schema.Struct({ account: Schema.String, integration: Schema.String, level: Level, exceptions: Names })),
});

export type Grant = typeof Grant.Type;

export type Account = { readonly account: string; readonly integration: string };

export type Effect = "read" | "write";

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

const selected = (tools: Grant["tools"], name: string) => (tools.kind === "all" ? true : tools.kind === "named" ? tools.names.includes(name) : !tools.names.includes(name));

const levelFor = (grant: Grant, accounts: ReadonlyArray<Account>, account: string, tool: CurrentTool): Level => {
  if (!accounts.some((held) => held.account === account && held.integration === tool.integration)) return "none";
  const entry = grant.entries.find((held) => held.account === account && held.integration === tool.integration);
  if (entry !== undefined) return entry.exceptions.includes(tool.name) ? "none" : entry.level;
  return grant.selection.kind === "allAccounts" ? grant.selection.defaultLevel : "none";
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
