import type { Output } from "@ownmcp/actions/registry";
import { Effect } from "effect";
import { version } from "./version.ts";

export const showStatus = (): Effect.Effect<Output<"status show">> => Effect.succeed({ version });
