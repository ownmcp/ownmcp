import { type Output, registry } from "@ownmcp/actions/registry";
import { Effect } from "effect";
import { engineTool } from "./tools.ts";
import { version } from "./version.ts";

export const showStatus = (): Effect.Effect<Output<"status show">> => Effect.succeed({ version });

export const statusTool = engineTool(
  {
    name: "ownmcp_status",
    title: "OwnMCP status",
    description: "Returns the version of the OwnMCP engine.",
    input: registry["status show"].input,
    output: registry["status show"].output,
    annotations: { readOnlyHint: true },
  },
  showStatus,
);
