import { compileRefusals } from "@ownmcp.dev/core/recipe-check";
import { checkClaims, type ClaimVerdict, validateClaims } from "@ownmcp.dev/format/claims";
import { type Change, type ChangedValue, changedValues, diffRecipes } from "@ownmcp.dev/format/diff";
import { casesFile, checkDirectory, type FileRefusal, sizeRefusal } from "@ownmcp.dev/format/directory";
import { type CompiledRecipe, rolesOf } from "@ownmcp.dev/format/document";
import { type CaseFailure, type CaseVerdict, runCases, writesWithoutRepeat } from "@ownmcp.dev/format/replay";
import type { Json } from "@ownmcp.dev/format/source";
import { Clock, Console, Effect, FileSystem, Result } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { CasesFailed, ClaimsFailed, RecipeRefused } from "./errors.ts";
import { refusalLine } from "./recipes.ts";

const directory = Argument.String("directory").pipe(Argument.withDescription("The recipe directory."));
const json = Flag.Boolean("json").pipe(Flag.withDefault(false), Flag.withDescription("Prints the result as one line of JSON."));

const failureLine = (failure: CaseFailure) => {
  switch (failure.kind) {
    case "mismatch":
      return `request ${failure.occurrence} does not match: expected ${failure.expected}, observed ${failure.observed}`;
    case "extraAttempt":
      return `request ${failure.occurrence} has no recorded exchange: observed ${failure.observed}`;
    case "unusedExchange":
      return `exchange ${failure.occurrence} was never requested: expected ${failure.expected}`;
    case "outcome":
      return `expected ${failure.expected}, observed ${failure.observed}`;
    case "unsupported":
      return failure.reason;
  }
};

const nameOf = ({ tool, id }: CaseVerdict) => `${tool}/${id}`;

const refuse = (refusals: ReadonlyArray<FileRefusal>, asJson: boolean) =>
  Effect.andThen(
    asJson ? Console.log(JSON.stringify({ error: { _tag: "RecipeRefused", refusals } })) : Effect.forEach(refusals, (refusal) => Console.error(refusalLine(refusal)), { discard: true }),
    Effect.fail(new RecipeRefused({ refusals: refusals.length })),
  );

const checked = (path: string, needsCases: boolean, asJson: boolean, refusalsIn: (recipe: CompiledRecipe) => ReadonlyArray<FileRefusal> = () => []) =>
  Effect.gen(function* () {
    const result = yield* checkDirectory(path);
    const missingCases: ReadonlyArray<FileRefusal> =
      needsCases && result.recipe !== undefined && result.cases === undefined && result.refusals.length === 0
        ? [{ file: casesFile, declaration: "", field: "", pointer: "", reason: "recipe test reads the replay cases from this file" }]
        : [];
    const refusals = [...result.refusals, ...missingCases, ...(result.recipe === undefined ? [] : refusalsIn(result.recipe))];
    if (result.recipe === undefined || result.logo === undefined || refusals.length > 0) return yield* refuse(refusals, asJson);
    return { recipe: result.recipe, cases: result.cases?.cases ?? [], logo: result.logo };
  });

const validate = Command.make("validate", { directory, json }, ({ directory, json }) =>
  Effect.gen(function* () {
    const { recipe, cases } = yield* checked(directory, false, json, compileRefusals);
    const tools = Object.keys(recipe.document.tools).length;
    yield* Console.log(json ? JSON.stringify({ recipe: recipe.document.id, tools, cases: cases.length }) : `${recipe.document.id}: ${tools} tools and ${cases.length} replay cases are valid.`);
  }),
).pipe(Command.withDescription("Checks a recipe directory: its files, recipe.json, icon.svg and cases.json."));

const test = Command.make("test", { directory, json }, ({ directory, json }) =>
  Effect.gen(function* () {
    const { recipe, cases } = yield* checked(directory, true, json);
    const verdicts = yield* runCases(recipe, cases);
    const failed = verdicts.filter(({ passed }) => !passed);
    const unrepeated = writesWithoutRepeat(recipe, verdicts).map((id): FileRefusal => ({ file: casesFile, declaration: "cases", field: "repeat", pointer: "/cases", reason: `no case holds the reply of the site to a repeated ${id}` }));
    if (failed.length === 0 && unrepeated.length > 0) return yield* refuse(unrepeated, json);
    if (json) {
      const cases = verdicts.map(({ tool, id, passed, attempts, claims, failures }) => ({ tool, id, passed, attempts, claims, failures }));
      const report = { passed: verdicts.length - failed.length, failed: failed.length, cases };
      yield* Console.log(JSON.stringify(failed.length === 0 ? report : { error: { _tag: "CasesFailed", ...report } }));
    } else {
      yield* Effect.forEach(verdicts, (verdict) => (verdict.passed ? Console.log(`pass ${nameOf(verdict)}`) : Console.error([`fail ${nameOf(verdict)}`, ...verdict.failures.map((failure) => `  ${failureLine(failure)}`)].join("\n"))), { discard: true });
      yield* Console.log(`${verdicts.length - failed.length} passed, ${failed.length} failed`);
    }
    if (failed.length > 0) return yield* new CasesFailed({ failed: failed.length });
  }),
).pipe(Command.withDescription("Runs the replay cases of a recipe directory offline against their recorded exchanges."));

const entriesSizeLimit = 4_000_000;
const entriesFile = Flag.String("entries").pipe(Flag.withDescription("The file with the evidence entries of the replay cases."));
const requireCurrent = Flag.Boolean("require-current").pipe(Flag.withDefault(false), Flag.withDescription("Fails for an expired entry and for a case without an entry."));

const claimLines = ({ id, case: name, state, reviewBy, reasons }: ClaimVerdict) => [`${state} ${id} ${name}${reviewBy === undefined ? "" : `, review by ${reviewBy}`}`, ...reasons.map((reason) => `  ${reason}`)].join("\n");

const evidence = Command.make("evidence", { directory, entries: entriesFile, requireCurrent, json }, ({ directory, entries: file, requireCurrent, json }) =>
  Effect.gen(function* () {
    const { recipe, cases } = yield* checked(directory, true, json);
    const fs = yield* FileSystem.FileSystem;
    const unreadable = refuse([{ file, declaration: "", field: "", pointer: "", reason: "the file cannot be read" }], json);
    const info = yield* Effect.result(fs.stat(file));
    if (Result.isFailure(info)) return yield* unreadable;
    const tooLarge = sizeRefusal(file, info.success.size, entriesSizeLimit);
    if (tooLarge !== undefined) return yield* refuse([tooLarge], json);
    const bytes = yield* Effect.result(fs.readFile(file));
    if (Result.isFailure(bytes)) return yield* unreadable;
    const claims = validateClaims(bytes.success);
    if (Result.isFailure(claims)) return yield* refuse(claims.failure.map((refusal) => ({ ...refusal, file })), json);
    const { entries, uncovered } = yield* checkClaims(recipe, cases, claims.success, yield* Clock.currentTimeMillis);
    const count = (state: ClaimVerdict["state"]) => entries.filter((entry) => entry.state === state).length;
    const [current, expired, failed] = [count("current"), count("expired"), count("failed")];
    const blocking = failed + (requireCurrent ? expired + uncovered.length : 0);
    if (json) {
      const report = { current, expired, failed, uncovered, entries };
      yield* Console.log(JSON.stringify(blocking === 0 ? report : { error: { _tag: "ClaimsFailed", ...report } }));
    } else {
      yield* Effect.forEach(entries, (entry) => (entry.state === "failed" ? Console.error(claimLines(entry)) : Console.log(claimLines(entry))), { discard: true });
      yield* Effect.forEach(uncovered, (name) => Console.log(`uncovered ${name}`), { discard: true });
      yield* Console.log(`${current} current, ${expired} expired, ${failed} failed, ${uncovered.length} cases without an entry`);
    }
    if (blocking > 0) return yield* new ClaimsFailed({ failed: blocking });
  }),
).pipe(Command.withDescription("Checks the evidence entries of a recipe directory against its replay cases and their review dates."));

const changeLine = ({ level, direction, path, reason, witness }: Change) => `${level} ${direction} ${path === "" ? "/" : path}: ${reason}${witness === undefined ? "" : `; witness ${JSON.stringify(witness)}`}`;

const invisible = String.raw`(?! )[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u{2800}]`;
const escaped = (text: string, hidden: RegExp) => text.replace(hidden, (character) => `\\u{${character.codePointAt(0)?.toString(16)}}`);
const quoted = (text: string) => `"${escaped(text.replace(/["\\]/gu, String.raw`\$&`), new RegExp(invisible, "gu"))}"`;
const visible = (text: string) => escaped(text, new RegExp(String.raw`${invisible}|\\(?=u\{)| (?= *$)`, "gu"));

const lineLimit = 100;

const linesOf = (value: Json): ReadonlyArray<string> => {
  if (typeof value === "string") return value.includes("\n") ? value.split("\n").map((line) => `| ${visible(line)}`) : [quoted(value)];
  if (typeof value !== "object" || value === null) return [JSON.stringify(value)];
  const [open, close] = Array.isArray(value) ? ["[", "]"] : ["{", "}"];
  const members = Object.entries(value).map(([name, item]) => ({ label: Array.isArray(value) ? "" : `${quoted(name)}: `, lines: linesOf(item), block: typeof item === "string" && item.includes("\n") }));
  const whole = `${open}${members.map(({ label, lines }) => `${label}${lines[0]}`).join(", ")}${close}`;
  if (members.every(({ lines }) => lines.length === 1) && [...whole].length <= lineLimit) return [whole];
  const inner = members.flatMap(({ label, lines: printed, block }, index) => {
    const lines = printed.map((line, at) => `${at === 0 ? label : block ? " ".repeat(label.length) : ""}${line}`);
    if (index === members.length - 1) return lines;
    return block ? [...lines, ","] : [...lines.slice(0, -1), `${lines.at(-1)},`];
  });
  return [open, ...inner.map((line) => `  ${line}`), close];
};

const valueLines = ({ pointer, before, after }: ChangedValue) => [
  `  ${visible(pointer)}`,
  ...(before === undefined ? [] : linesOf(before).map((line) => `    - ${line}`)),
  ...(after === undefined ? [] : linesOf(after).map((line) => `    + ${line}`)),
];

const requestGroup = "requests and sign-in";
const otherGroup = "everything else";
const groups = new Map([
  ["operations", requestGroup],
  ["auth", requestGroup],
  ["results", "results"],
  ["limits", "limits"],
  ["tools", "tools"],
  ["entities", "entities"],
  ["views", "views"],
  ["logo", "logo"],
]);
const resultMembers = new Set(["output", "projection", "rows"]);
const requestMembers = new Map([
  ["tools", new Set(["task", "aliases"])],
  ["entities", new Set(["key"])],
]);
const feedingOf = (recipes: ReadonlyArray<CompiledRecipe>) => new Set(recipes.flatMap(({ document }) => Object.values(document.tools).flatMap(({ task }) => rolesOf(task).slice(0, -1).map(([, id]) => id))));
const groupOf = ({ pointer }: ChangedValue, feeding: ReadonlySet<string>) => {
  const [, declaration = "", name = "", member = ""] = pointer.split("/");
  if ((declaration === "tools" && member === "") || requestMembers.get(declaration)?.has(member)) return requestGroup;
  if (declaration === "operations" && resultMembers.has(member) && !feeding.has(name)) return "results";
  return groups.get(declaration) ?? otherGroup;
};

const section = (title: string, lines: ReadonlyArray<string>) => (lines.length === 0 ? [] : [title, ...lines]);
const groupLines = (values: ReadonlyArray<ChangedValue>, feeding: ReadonlySet<string>) =>
  [...new Set([...groups.values(), otherGroup])].flatMap((group) => section(group, values.filter((value) => groupOf(value, feeding) === group).flatMap(valueLines)));

const released = Argument.String("released").pipe(Argument.withDescription("The released recipe directory."));
const candidate = Argument.String("candidate").pipe(Argument.withDescription("The candidate recipe directory."));

const diff = Command.make("diff", { released, candidate, json }, ({ released, candidate, json }) =>
  Effect.gen(function* () {
    const before = yield* checked(released, false, json);
    const after = yield* checked(candidate, false, json);
    const { level, changes, notes, structure } = diffRecipes(before.recipe, after.recipe, before.cases);
    const changeLines = changes.map((change) => visible(`  ${changeLine(change)}`));
    const noteLines = notes.map(({ path, reason }) => visible(`  note ${path}: ${reason}`));
    const values = changedValues({ ...before.recipe.document, logo: before.logo }, { ...after.recipe.document, logo: after.logo });
    yield* json ? Console.log(JSON.stringify({ level, changes, notes, structure, values })) : Console.log([`${level}: ${changes.length} changes, ${values.length} changed values`, ...groupLines(values, feedingOf([before.recipe, after.recipe])), ...section("changes", changeLines), ...section("notes", noteLines)].join("\n"));
  }),
).pipe(Command.withDescription("Compares a candidate recipe directory with the released one, prints every changed value of the recipe and its logo, and names the release level it requires. It does not compare cases.json."));

export const recipe = Command.make("recipe").pipe(Command.withSubcommands([validate, test, evidence, diff]), Command.withDescription("Checks, tests and compares recipe directories."));
