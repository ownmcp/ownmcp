import { Effect } from "effect";
import { Development } from "../../src/bridge/own-bridges.ts";
import { runEngine } from "../../src/engine.ts";
import { productToolbox } from "../../src/product.ts";

await runEngine(Effect.tap(productToolbox, () => Effect.flatMap(Development, (isOn) => Effect.logInfo(`folder bridges ${isOn ? "on" : "off"}`))));
