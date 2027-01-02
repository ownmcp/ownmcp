import { Result, Schema } from "effect";
import { type CompiledRecipe, pagesOfTask, rolesOf, type Task, taskFor, tasksOf, type Tool } from "./document.ts";
import type { SectionsTask } from "./page.ts";
import { type AuthorSchema, importAuthorSchema } from "./profile.ts";
import type { Json } from "./source.ts";
import { declaredOf, isObject, type JsonObject, requiredOf } from "./values.ts";

export { declaredOf, isObject, type JsonObject, requiredOf } from "./values.ts";

const constrainsExtras = (schema: Json) => {
  const extras = isObject(schema) ? schema["additionalProperties"] : undefined;
  return isObject(extras) && Object.keys(extras).length > 0;
};

const picked = (input: JsonObject, names: Iterable<string>): JsonObject => Object.fromEntries([...names].flatMap((name) => (Object.hasOwn(input, name) ? [[name, input[name] ?? null] as const] : [])));

export interface InputSource {
  readonly at: ReadonlyArray<string>;
  readonly input: AuthorSchema;
}

const imported = (document: JsonObject) => Result.getOrThrowWith(importAuthorSchema("input", "call", document), ([{ reason }]) => new Error(reason));

const without = (name: string, { document }: AuthorSchema): AuthorSchema => {
  const properties = isObject(document["properties"]) ? document["properties"] : {};
  return imported({ ...document, properties: Object.fromEntries(Object.entries(properties).filter(([field]) => field !== name)), required: requiredOf(document).filter((field) => field !== name) });
};

const optional = ({ document }: AuthorSchema) => imported(Object.fromEntries(Object.entries(document).filter(([name]) => name !== "required")));

const sectionsInput = ({ sections, default: first }: SectionsTask) =>
  imported({
    type: "object",
    properties: {
      sections: {
        type: "array",
        items: { type: "string", enum: Object.keys(sections) },
        description: [first.length === 0 ? "The parts to read. Without it, no part is read." : `The parts to read. Without it, the call reads ${first.join(", ")}.`, ...Object.entries(sections).map(([name, { description }]) => `${name}: ${description}`)].join("\n"),
      },
    },
  });

export const inputSourcesOf = (recipe: CompiledRecipe, task: Task): ReadonlyArray<InputSource> => {
  const taken = <Part extends { readonly input: AuthorSchema }>(parts: ReadonlyMap<string, Part>, kind: string, ids: ReadonlyArray<string>, change: (input: AuthorSchema) => AuthorSchema = (input) => input) =>
    ids.flatMap((id) => {
      const part = parts.get(id);
      return part === undefined ? [] : [{ at: [kind, id, "input"], input: change(part.input) }];
    });
  const supplied = task.kind === "sections" && "operation" in task.head ? task.head.input : undefined;
  return [
    ...taken(recipe.operations, "operations", rolesOf(task).map(([, id]) => id), task.kind === "page" ? optional : undefined),
    ...taken(recipe.pages, "pages", pagesOfTask(task), supplied === undefined ? undefined : (input) => without(supplied, input)),
    ...(task.kind === "press" ? taken(recipe.presses, "presses", [task.press]) : []),
    ...(task.kind === "sections" ? [{ at: ["tools"], input: sectionsInput(task) }] : []),
  ];
};

export const turnsPages = (recipe: CompiledRecipe, task: Task) =>
  task.kind === "page" ? recipe.pages.get(task.page)?.declaration.paging !== undefined : task.kind === "listPaged" && ["cursor", "nextLink"].includes(recipe.operations.get(task.list)?.declaration.paging?.kind ?? "");

const takenBy = (recipe: CompiledRecipe, task: Task) => new Set([...inputSourcesOf(recipe, task).flatMap(({ input: { document } }) => declaredOf(document)), ...(turnsPages(recipe, task) ? ["continuation"] : [])]);

export const chosenTask = (recipe: CompiledRecipe, tool: Pick<Tool, "task" | "given">, input: JsonObject): Result.Result<Task, "InputInvalid"> => {
  const chosen = taskFor(tool, input);
  const taken = takenBy(recipe, chosen);
  const stray = tasksOf(tool).some((task) => task !== chosen && [...takenBy(recipe, task)].some((name) => !taken.has(name) && Object.hasOwn(input, name)));
  return stray ? Result.fail("InputInvalid") : Result.succeed(chosen);
};

export const toolInputOf = (recipe: CompiledRecipe, task: Task, input: Json): Result.Result<JsonObject, "InputInvalid"> => {
  if (!isObject(input)) return Result.fail("InputInvalid");
  const sources = inputSourcesOf(recipe, task).map(({ input: source }) => source);
  const declared = new Set(sources.flatMap(({ document }) => declaredOf(document)));
  const closed = sources.some(({ document }) => document["additionalProperties"] === false);
  const undeclared = Object.keys(input).filter((name) => !declared.has(name));
  if (closed && undeclared.length > 0) return Result.fail("InputInvalid");
  const valid = sources.every(({ document, codec }) => {
    const names = constrainsExtras(document) ? [...declaredOf(document), ...undeclared] : declaredOf(document);
    return Result.isSuccess(Schema.decodeUnknownResult(codec)(picked(input, names), { onExcessProperty: "error" }));
  });
  return valid ? Result.succeed(picked(input, declared)) : Result.fail("InputInvalid");
};
