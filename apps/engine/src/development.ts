import { Layer } from "effect";
import { DevTools } from "effect/devtools";
import { allowlistedWebSocket } from "./development-allowlist.ts";
import { runEngine } from "./engine.ts";
import { productToolbox } from "./product.ts";
import { writeGrace } from "./session.ts";

await runEngine(productToolbox, writeGrace, DevTools.layerWebSocket("ws://127.0.0.1:34437").pipe(Layer.provide(allowlistedWebSocket)));
