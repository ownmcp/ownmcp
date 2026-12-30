import { Effect } from "effect";
import { engine } from "$lib/shell.ts";
import { places } from "./catalog.ts";
import { rereading } from "./pages/reads.ts";

const showRoute = Effect.scoped(Effect.flatMap(engine, (client) => client["tailscale show"]({})));

export const turnRoute = (on: boolean) => Effect.scoped(Effect.flatMap(engine, (client) => client["tailscale route"]({ on })));

export const routeReads = rereading(showRoute, places.privateNetwork);

export const routeReadsOften = rereading(showRoute, places.privateNetwork, 1_000);
