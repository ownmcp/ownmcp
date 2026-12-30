import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { RecipeBytes } from "@ownmcp.dev/core/recipe-check";
import { Effect, Layer, Logger, Option } from "effect";
import { isolatedEnvironment, scratch } from "../test/harness.ts";
import { lines, readyEndpoint } from "../test/engine-lines.ts";
import { testEngine, testEngineOf } from "../test/platform-engine.ts";
import { forget, hear } from "../test/process-errors.ts";
import { Recipes } from "./accounts.ts";
import { layerRecipes } from "./recipes.ts";

type Document = { id: string; operations: { [id: string]: { condition?: unknown } } };

const site = path.join(import.meta.dir, "..", "..", "..", "fixtures", "site");
const filesOf = (directory: string): RecipeBytes => ({ recipe: readFileSync(path.join(site, directory, "recipe.json")), logo: readFileSync(path.join(site, directory, "icon.svg")) });
const [fixture, open] = [filesOf("recipe"), filesOf("open")];

const edited = ({ recipe, logo }: RecipeBytes, edit: (document: Document) => void): RecipeBytes => {
  const document = JSON.parse(new TextDecoder().decode(recipe)) as Document;
  edit(document);
  return { recipe: new TextEncoder().encode(JSON.stringify(document)), logo };
};

const loaded = async (files: ReadonlyArray<RecipeBytes>) => {
  const warnings: Array<string> = [];
  const logger = Logger.make(({ message }) => void warnings.push(String(message)));
  const seen = await Effect.runPromise(
    Effect.gen(function* () {
      const recipes = yield* Recipes;
      return recipes.ids().map((id) => [id, Option.getOrUndefined(Option.map(recipes.of(id), ({ document }) => document.name)), Option.getOrUndefined(recipes.logoOf(id))]);
    }).pipe(Effect.provide(Layer.provide(layerRecipes(Effect.succeed(files)), Logger.layer([logger])))),
  );
  return { seen, warnings };
};

const shown = (files: RecipeBytes) => {
  const { id, name } = JSON.parse(new TextDecoder().decode(files.recipe)) as { id: string; name: string };
  return [id, name, new TextDecoder().decode(files.logo)];
};

describe("the recipes an engine starts with", () => {
  test("are the ones of its source, each with its name and logo, and none for an empty source", async () => {
    expect([await loaded([fixture, open]), await loaded([])]).toEqual([
      { seen: [shown(fixture), shown(open)], warnings: [] },
      { seen: [], warnings: [] },
    ]);
  });

  test("leave out a recipe with a write without a condition, a refused logo or a broken document, and say why, while the other recipe stays", async () => {
    const unconditioned = edited(fixture, ({ operations }) => delete operations["sendMessage"]?.condition);
    const logo = { ...fixture, logo: new TextEncoder().encode("<svg/>") };
    const broken = { ...fixture, recipe: new TextEncoder().encode("{}") };
    const answers = [];
    for (const refused of [unconditioned, logo, broken]) answers.push(await loaded([refused, open]), await loaded([open, refused]));
    expect(answers.map(({ seen }) => seen)).toEqual(answers.map(() => [shown(open)]));
    expect(answers.map(({ warnings }) => warnings.length)).toEqual(answers.map(() => 1));
    expect(answers.flatMap(({ warnings }, index) => (index % 2 === 0 ? warnings : []))).toEqual([
      "A recipe is refused, so its tools stay off. recipe.json /operations/sendMessage/condition: a write declares the condition that tells its result apart from a refusal",
      expect.stringContaining("A recipe is refused, so its tools stay off. icon.svg: "),
      expect.stringContaining("A recipe is refused, so its tools stay off. recipe.json"),
    ]);
  });

  test("leave out a recipe whose names hold line breaks, control characters and 100,000 letters with one short line in the log", async () => {
    const forged = 'x"\ntimestamp=2026-01-01T00:00:00.000Z level=INFO message="forged';
    const hostile = [forged, "\r\u001b[2J\u0085\u2028\u202e", "a".repeat(100_000), ...Array.from({ length: 40 }, (_, at) => `line ${at}\n`)];
    const refused = edited(fixture, ({ operations }) => hostile.forEach((name) => (operations[name] = {})));
    const { seen, warnings } = await loaded([refused, open]);
    const [line = ""] = warnings;
    expect({ seen, lines: warnings.length, controls: /[\p{Cc}\p{Zl}\p{Zp}]|\p{Bidi_Control}/u.test(line), short: line.length < 3_000, forged: line.includes("x\"\\u000atimestamp=2026"), more: /; and \d+ more$/u.test(line) }).toEqual({
      seen: [shown(open)],
      lines: 1,
      controls: false,
      short: true,
      forged: true,
      more: true,
    });
  });

  test("hold the first of two recipes with one id and say that the second is refused", async () => {
    const second = edited(open, (document) => void (document.id = shown(fixture)[0] ?? ""));
    expect(await loaded([fixture, second])).toEqual({ seen: [shown(fixture)], warnings: [`A second recipe of ${shown(fixture)[0]} is refused.`] });
  });

  test("are on the command line of an engine that was started with their source", async () => {
    const env = { ...isolatedEnvironment(), LOCALAPPDATA: scratch("local-app-data") };
    const engine = Bun.spawn([process.execPath, ...testEngineOf(path.join(import.meta.dir, "..", "test", "recipe-engine.ts")), "daemon", "--supervised"], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    void hear("engine", engine.stderr);
    try {
      await readyEndpoint(lines(engine.stdout));
      const listing = Bun.spawn([process.execPath, ...testEngine, "cli", "integration", "list", "--json"], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [stdout, exitCode] = await Promise.all([listing.stdout.text(), listing.exited]);
      const { integrations } = JSON.parse(stdout) as { integrations: ReadonlyArray<{ integration: string }> };
      expect({ exitCode, listed: integrations.map(({ integration }) => integration) }).toEqual({ exitCode: 0, listed: ["site-open"] });
    } finally {
      engine.kill("SIGKILL");
      await engine.exited;
      forget();
    }
  });
});
