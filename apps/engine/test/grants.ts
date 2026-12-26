import type { Grant, GrantEdit } from "@ownmcp/contracts/grant";
import { Effect } from "effect";
import { Profiles } from "../src/profiles.ts";

export const noEdit: GrantEdit = { accepted: [], removed: [] };

export const regranted = (grant: Grant) =>
  Effect.flatMap(Profiles, (profiles) =>
    Effect.flatMap(profiles.access(grant.principal), ({ revision }) =>
      profiles.save({ grant, expectedRevision: revision, edit: noEdit }, Effect.succeed({ resources: grant.entries, tools: grant.known.map((name) => ({ name, effect: "read" as const, integration: "" })), unseen: [], absent: [], uninstalled: [] })),
    ),
  );
