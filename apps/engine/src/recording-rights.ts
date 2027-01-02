import type { Grant } from "@ownmcp.dev/contracts/grant";
import type { ChangingAction } from "@ownmcp.dev/contracts/authoring";
import { type Authorities, authorize, type CurrentTool, type Fenced, grantDenied, type GrantDenied, idOf, managesAccount, type Resource } from "@ownmcp.dev/core/grant";
import { Effect, Result } from "effect";
import { toolOf } from "./author.ts";

const actions: Record<ChangingAction, true> = { navigate: true, click: true, type: true, press: true };

const toolsIn = (integration: string) => Object.keys(actions).map((action): CurrentTool => ({ name: toolOf(action as ChangingAction), effect: "write", integration }));

export const mayRecordIn = (current: Authorities, account: string) => {
  const held = current.accounts.find((resource) => idOf(resource) === account);
  if (held === undefined) return false;
  if (!("grant" in current)) return true;
  const changing = current.tools.filter(({ effect, integration }) => effect === "write" && integration === held.integration);
  return managesAccount(current.grant, current.accounts, account) && changing.every(({ name }) => Result.isSuccess(authorize(current, { tool: name, account })));
};

const overOnly = (current: Authorities, resource: Resource, grantOf: (grant: Grant) => Grant): Authorities => {
  const held = { accounts: [resource], tools: toolsIn(resource.integration) };
  return "grant" in current ? { ...current, ...held, grant: grantOf(current.grant) } : { ...current, ...held };
};

export const recordingInAccount =
  (fenced: Fenced, account: string): Fenced =>
  <A, E, R>(work: (current: Authorities, notAfter: number) => Effect.Effect<A, E, R>) =>
    fenced((current, notAfter): Effect.Effect<A, E | GrantDenied, R> => {
      const resource = current.accounts.find((held) => idOf(held) === account);
      return resource !== undefined && mayRecordIn(current, account) ? work(overOnly(current, resource, (grant) => ({ ...grant, newTools: "level" })), notAfter) : Effect.fail(grantDenied);
    });

export const recordingOnWebsite =
  (fenced: Fenced, account: string): Fenced =>
  (work) =>
    fenced((current, notAfter) =>
      work(
        overOnly(current, { kind: "account", account, integration: account }, ({ principal }) => ({ principal, selection: { kind: "allAccounts", defaultLevel: "readWrite" }, newTools: "level", known: [], entries: [] })),
        notAfter,
      ),
    );
