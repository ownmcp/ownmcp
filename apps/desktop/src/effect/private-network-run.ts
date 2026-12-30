import { Effect } from "effect";
import { engine } from "$lib/shell.ts";
import { places } from "./catalog.ts";
import { rereading, rereadingAside } from "./pages/reads.ts";

const showRoute = Effect.scoped(Effect.flatMap(engine, (client) => client["tailscale show"]({})));

export const turnRoute = (on: boolean) => Effect.scoped(Effect.flatMap(engine, (client) => client["tailscale route"]({ on })));

export const routeReads = rereading(showRoute, places.privateNetwork);

const often = 1_000;

export const routeReadsOften = rereading(showRoute, places.privateNetwork, often);

export const routeReadsAside = rereadingAside(showRoute, places.privateNetwork, often);
