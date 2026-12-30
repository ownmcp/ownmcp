import { type CompiledRecipe, probePartsOf } from "@ownmcp.dev/format/document";
import { sameJson } from "@ownmcp.dev/format/request";

const chromePartsOf = (recipe: CompiledRecipe) => ({ auth: recipe.document.auth, probes: Object.fromEntries([...recipe.origins.keys()].map((origin) => [origin, probePartsOf(recipe, origin) ?? null])) });

export const sharesChrome = (one: CompiledRecipe, other: CompiledRecipe) => one === other || sameJson(chromePartsOf(one), chromePartsOf(other));
