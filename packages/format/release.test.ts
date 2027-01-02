import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Result } from "effect";
import { validateRecipe } from "./document.ts";
import { RecipeVersion, type RegistryEntry } from "./registry.ts";
import { releaseOf } from "./release.ts";
import { toolSchemasOf } from "./tool-schema.ts";

const fixture = (name: string) => readFileSync(new URL(`../../fixtures/site/recipe/${name}`, import.meta.url), "utf8");
const encode = (text: string) => new TextEncoder().encode(text);
const [recipe, logo, cases] = [fixture("recipe.json"), fixture("icon.svg"), fixture("cases.json")];
const readme = "# Fixture site\n";
const listed = (path: string, text: string) => ({ path, length: encode(text).byteLength, sha256: createHash("sha256").update(text).digest("hex") });
const entry: RegistryEntry = {
  id: "fixture-site",
  version: RecipeVersion.make("1.0.0"),
  publisher: { id: "ownmcp", name: "OwnMCP" },
  sameId: [],
  name: "Fixture site",
  logo,
  recipe,
  readme,
  source: { repository: "ownmcp-integrations/fixture", repositoryId: 7, commit: "a".repeat(40) },
  files: [listed("README.md", readme), listed("cases.json", cases), listed("icon.svg", logo), listed("recipe.json", recipe)],
};
const schemasOf = (made: ReturnType<typeof toolSchemasOf>) => {
  const { input, output } = Result.getOrThrow(made);
  return { input: input.document, output: output.document };
};
const refusedOf = (held: RegistryEntry, text: string | undefined = cases) => Result.match(releaseOf(held, text === undefined ? undefined : encode(text)), { onSuccess: () => [], onFailure: (reasons) => reasons });

describe("the page of a release", () => {
  const release = Result.getOrThrow(releaseOf(entry, encode(cases)));

  test("has each tool with the two schemas that the app shows, and whether it writes", () => {
    const compiled = Result.getOrThrow(validateRecipe(encode(recipe)));
    const tools = Object.entries(compiled.document.tools).map(([name, tool]) => ({ name, description: tool.description, ...schemasOf(toolSchemasOf(compiled, name, tool)) }));
    expect(release.tools.map(({ effect: _effect, ...tool }) => tool)).toEqual(tools);
    expect(Object.fromEntries(release.tools.map(({ name, effect }) => [name, effect]))).toEqual(expect.objectContaining({ whoami: "read", send_message: "write" }));
  });

  test("has the input and the result of a case as its example, and nothing of the recorded site", () => {
    const { cases: held } = JSON.parse(cases) as { readonly cases: ReadonlyArray<{ readonly id: string; readonly tool: string; readonly input: unknown; readonly continuation?: string; readonly expect: object }> };
    const wanted = held.flatMap(({ id, tool, input, continuation, expect: { result } }: (typeof held)[number] & { readonly expect: { readonly result?: unknown } }) => (result === undefined || continuation !== undefined ? [] : [{ id, tool, input, result }]));
    expect({ examples: release.examples, some: wanted.length > 0 }).toEqual({ examples: wanted, some: true } as never);
  });

  test("has the publisher, the source, the README and the files of the entry", () => {
    expect({ recipe: release.recipe, readme: release.readme, files: release.files }).toEqual({ recipe: { id: entry.id, version: entry.version, publisher: entry.publisher, name: entry.name, source: entry.source }, readme, files: entry.files } as never);
  });

  test("is the same after it was written as JSON and read again", () => {
    expect(JSON.parse(JSON.stringify(release))).toEqual(release);
  });

  test("is refused for a file with one other byte", () => {
    const other = (text: string) => `${text.slice(0, -1)} `;
    expect({ readme: refusedOf({ ...entry, readme: other(readme) }), logo: refusedOf({ ...entry, logo: other(logo) }), recipe: refusedOf({ ...entry, recipe: other(recipe) }), cases: refusedOf(entry, other(cases)) }).toEqual({
      readme: ["README.md has other bytes than the listed ones"],
      logo: ["icon.svg has other bytes than the listed ones"],
      recipe: ["recipe.json has other bytes than the listed ones"],
      cases: ["cases.json has other bytes than the listed ones"],
    });
  });

  test("is refused for a file that the list lacks, and for a listed file that is absent", () => {
    const { readme: _readme, ...without } = entry;
    expect({ unlisted: refusedOf({ ...entry, files: (entry.files ?? []).filter(({ path }) => path !== "README.md") }), absent: refusedOf(without) }).toEqual({ unlisted: ["README.md is not listed"], absent: ["README.md is listed, and the release has no such file"] });
    expect(Result.isFailure(releaseOf(entry))).toBe(true);
  });
});
