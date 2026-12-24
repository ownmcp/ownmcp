import { readFileSync } from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { runEngine } from "../src/engine.ts";
import { productToolbox } from "../src/product.ts";

const site = path.join(import.meta.dir, "..", "..", "..", "fixtures", "site", "open");

await runEngine(productToolbox, undefined, undefined, undefined, Effect.succeed([{ recipe: readFileSync(path.join(site, "recipe.json")), logo: readFileSync(path.join(site, "icon.svg")) }]));
