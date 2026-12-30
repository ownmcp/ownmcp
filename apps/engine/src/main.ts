import { Effect, Layer, Schedule } from "effect";
import icon from "../../../fixtures/site/recipe/icon.svg" with { type: "text" };
import recipe from "../../../fixtures/site/recipe/recipe.json" with { type: "text" };
import { layerWith } from "../../../fixtures/site/site.ts";
import { runEngine } from "./engine.ts";
import { productToolbox } from "./product.ts";

const ports = { origin: 47841, transport: 47842 };

const bytesOf = (text: string) => new TextEncoder().encode(text);

const text = String(recipe)
  .replaceAll("http://127.0.0.1:8787", `http://127.0.0.1:${ports.origin}`)
  .replaceAll("http://127.0.0.1:8788", `http://127.0.0.1:${ports.transport}`)
  .replaceAll("Fixture site", "Test site")
  .replaceAll("fixture site", "test site");

const site = Layer.effectDiscard(
  Layer.build(layerWith({ ports })).pipe(
    Effect.retry({ times: 10, schedule: Schedule.spaced("500 millis") }),
    Effect.catchCause((cause) => Effect.logError("The test site did not start", cause)),
  ),
);

await runEngine(productToolbox, undefined, site, undefined, Effect.succeed([{ recipe: bytesOf(text), logo: bytesOf(icon) }]));
