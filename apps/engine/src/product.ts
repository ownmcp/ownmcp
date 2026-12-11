import { actions, mcpNameOf, mcpOf } from "@ownmcp/actions/registry";
import { Effect } from "effect";
import { actionTools } from "./actions.ts";
import { makeToolbox } from "./tools.ts";

export const productToolNames = [...actions.requests.values()].filter((rpc) => mcpOf(rpc) !== "none").map(mcpNameOf);

export const productToolbox = Effect.flatMap(actionTools, (tools) => makeToolbox({ tools, resources: [] }));
