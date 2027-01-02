import { type Grant, GrantAccess, type GrantEdit } from "@ownmcp.dev/contracts/grant";
import { Effect, Schema } from "effect";
import { Profiles, stdio } from "../src/profiles.ts";
import { callAction } from "./platform-engine.ts";

export const noEdit: GrantEdit = { accepted: [], removed: [] };

const decodeAccess = Schema.decodeUnknownSync(GrantAccess);

export const savedNewTools = async (target: Parameters<typeof callAction>[0], newTools: Grant["newTools"]) => {
  const { grant, revision } = decodeAccess(await callAction(target, "client access", { principal: stdio("default") }));
  return decodeAccess(await callAction(target, "client grant", { grant: { ...grant, newTools }, expectedRevision: revision, edit: noEdit })).grant.newTools;
};

export const regranted = (grant: Grant) =>
  Effect.flatMap(Profiles, (profiles) =>
    Effect.flatMap(profiles.access(grant.principal), ({ revision }) =>
      profiles.save({ grant, expectedRevision: revision, edit: noEdit }, Effect.succeed({ resources: grant.entries, tools: grant.known.map((name) => ({ name, effect: "read" as const, integration: "" })), unseen: [], absent: [], uninstalled: [], erased: [] })),
    ),
  );
