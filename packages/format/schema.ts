import { Schema } from "effect";
import { ReplayCases } from "./cases.ts";
import { RecipeDocument } from "./document.ts";

export const recipeSchemaFile = new URL("./recipe.schema.json", import.meta.url);
export const casesSchemaFile = new URL("./cases.schema.json", import.meta.url);

const dialect = "https://json-schema.org/draft/2020-12/schema";

export const emitted = (codec: Schema.Top) => {
  const { schema, definitions } = Schema.toJsonSchemaDocument(Schema.toEncoded(codec), { onExcessProperty: "error" });
  return { $schema: dialect, ...schema, ...(Object.keys(definitions).length === 0 ? {} : { $defs: definitions }) };
};

const rendered = (codec: Schema.Top) => `${JSON.stringify(emitted(codec), null, 2)}\n`;

export const renderRecipeSchema = () => rendered(RecipeDocument);
export const renderCasesSchema = () => rendered(ReplayCases);

if (import.meta.main) await Promise.all([Bun.write(recipeSchemaFile, renderRecipeSchema()), Bun.write(casesSchemaFile, renderCasesSchema())]);
