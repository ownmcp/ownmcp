import { createHash } from "node:crypto";
import { Result } from "effect";
import { logoFile } from "./brand.ts";
import { type ReplayCase, validateCases } from "./cases.ts";
import { casesFile, readmeFile, recipeFile } from "./directory.ts";
import { type CompiledRecipe, type Refusals, type Tool, validateRecipe } from "./document.ts";
import type { Publisher, RecipeVersion, RegistryEntry, ReleasedFile } from "./registry.ts";
import type { Json } from "./source.ts";
import { summarizeTool } from "./summary.ts";
import { toolSchemasOf } from "./tool-schema.ts";

export const releaseFormat = "ownmcp.release";
export const releaseVersion = 1;

export interface ReleasedTool {
  readonly name: string;
  readonly description: string;
  readonly effect: "read" | "write";
  readonly input: Json;
  readonly output: Json;
}

export interface ReleasedExample {
  readonly id: string;
  readonly tool: string;
  readonly input: Json;
  readonly result: Json;
}

export interface Release {
  readonly format: typeof releaseFormat;
  readonly version: typeof releaseVersion;
  readonly recipe: { readonly id: string; readonly version: RecipeVersion; readonly publisher: Publisher; readonly name: string; readonly source: { readonly repository: string; readonly repositoryId: number; readonly commit: string } };
  readonly readme?: string;
  readonly files: ReadonlyArray<ReleasedFile>;
  readonly tools: ReadonlyArray<ReleasedTool>;
  readonly examples: ReadonlyArray<ReleasedExample>;
}

type Refused = ReadonlyArray<string>;

const refused = (...reasons: Refused) => Result.fail(reasons);

const told = (file: string, refusals: Refusals): Refused => refusals.map(({ pointer, reason }) => `${file} ${pointer} ${reason}`);

const encode = (text: string) => new TextEncoder().encode(text);

const differences = (listed: ReadonlyArray<ReleasedFile>, held: ReadonlyMap<string, Uint8Array>): Refused => [
  ...listed.filter(({ path }, index) => !held.has(path) || listed.findIndex((other) => other.path === path) !== index).map(({ path }) => `${path} is listed, and the release has no such file`),
  ...[...held].flatMap(([name, bytes]) => {
    const file = listed.find(({ path }) => path === name);
    if (file === undefined) return [`${name} is not listed`];
    return file.length === bytes.byteLength && file.sha256 === createHash("sha256").update(bytes).digest("hex") ? [] : [`${name} has other bytes than the listed ones`];
  }),
];

const toolOf = (recipe: CompiledRecipe, name: string, tool: Tool): Result.Result<ReleasedTool, Refused> =>
  Result.gen(function* () {
    const { input, output } = yield* Result.mapError(toolSchemasOf(recipe, name, tool), (refusals) => told(recipeFile, refusals));
    const { effect } = yield* Result.mapError(summarizeTool(recipe, name), ({ _tag }) => [`the tool ${name} has no summary: ${_tag}`]);
    return { name, description: tool.description, effect, input: input.document, output: output.document };
  });

const exampleOf = ({ id, tool, input, expect, continuation }: ReplayCase): ReadonlyArray<ReleasedExample> => ("result" in expect && continuation === undefined ? [{ id, tool, input, result: expect.result }] : []);

export const releaseOf = (entry: RegistryEntry, cases?: Uint8Array): Result.Result<Release, Refused> =>
  Result.gen(function* () {
    const { id, version, publisher, name, source, readme, files } = entry;
    if (source === undefined || files === undefined) return yield* refused("the entry has no source or no files");
    const wrong = differences(files, new Map([[recipeFile, encode(entry.recipe)], [logoFile, encode(entry.logo)], ...(readme === undefined ? [] : [[readmeFile, encode(readme)] as const]), ...(cases === undefined ? [] : [[casesFile, cases] as const])]));
    if (wrong.length > 0) return yield* refused(...wrong);
    const recipe = yield* Result.mapError(validateRecipe(encode(entry.recipe)), (refusals) => told(recipeFile, refusals));
    const replayed = cases === undefined ? [] : (yield* Result.mapError(validateCases(cases, recipe), (refusals) => told(casesFile, refusals))).cases;
    const tools = yield* Result.all(Object.entries(recipe.document.tools).map(([tool, declared]) => toolOf(recipe, tool, declared)));
    return { format: releaseFormat, version: releaseVersion, recipe: { id, version, publisher, name, source }, ...(readme === undefined ? {} : { readme }), files, tools, examples: replayed.flatMap(exampleOf) };
  });
