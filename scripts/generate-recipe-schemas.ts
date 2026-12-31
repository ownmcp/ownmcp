import { casesSchemaFile, recipeSchemaFile, renderCasesSchema, renderRecipeSchema } from "../packages/format/schema.ts";

await Promise.all([Bun.write(recipeSchemaFile, renderRecipeSchema()), Bun.write(casesSchemaFile, renderCasesSchema())]);
