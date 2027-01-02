import { createHash } from "node:crypto";
import { Result, Schema, SemVer } from "effect";
import { decodedFile, fileRefusals } from "./cases.ts";
import { answerPartsOf, type CompiledOperation, type CompiledPage, type CompiledRecipe, type Operation, probePartsOf, RecipeDocument, type Refusals, rolesOf, type Task, tasksOf, type Tool } from "./document.ts";
import { declaredOf, requiredOf } from "./input.ts";
import { canonicalJson } from "./json.ts";
import { sameJson } from "./request.ts";
import type { Json } from "./source.ts";

export const registryFile = "recipes.json";
export const registryFormat = 1;
export const registryLine = 1;
export const registrySizeLimit = 4_000_000;

const isRelease = (text: string) => Result.match(SemVer.parse(text), { onFailure: () => false, onSuccess: (version) => !SemVer.isPrerelease(version) && !SemVer.hasBuild(version) });

export const RecipeVersion = Schema.String.check(Schema.makeFilter(isRelease, { expected: "a version of three numbers, such as 1.10.0" })).pipe(Schema.brand("RecipeVersion"));
export type RecipeVersion = typeof RecipeVersion.Type;

const { id: RecipeId } = RecipeDocument.fields;
const SignInDigest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));

export const RegistryEntry = Schema.Struct({
  id: RecipeId,
  version: RecipeVersion,
  sameId: Schema.Array(SignInDigest),
  name: Schema.NonEmptyString,
  logo: Schema.String,
  recipe: Schema.String,
});
export type RegistryEntry = typeof RegistryEntry.Type;

export const WithdrawnRange = Schema.Struct({ id: RecipeId, from: RecipeVersion, through: RecipeVersion });
export type WithdrawnRange = typeof WithdrawnRange.Type;

const Withdrawal = Schema.Struct({ ...WithdrawnRange.fields, reason: Schema.NonEmptyString });
export type Withdrawal = typeof Withdrawal.Type;

export const Registry = Schema.Struct({
  format: Schema.Literal(registryFormat).annotate({ message: `this version of OwnMCP reads the registry format ${registryFormat} alone` }),
  recipes: Schema.Array(RegistryEntry),
  withdrawn: Schema.Array(Withdrawal),
}).annotate({ identifier: "Registry" });
export type Registry = typeof Registry.Type;

const decode = decodedFile("registry", Registry, "ignore");
const { refusalAt, failed } = fileRefusals("registry");

export const compareVersions = (left: RecipeVersion, right: RecipeVersion) => SemVer.Order(SemVer.parseUnsafe(left), SemVer.parseUnsafe(right));

export const validateRegistry = (bytes: Uint8Array): Result.Result<Registry, Refusals> => {
  if (bytes.byteLength > registrySizeLimit) return failed([refusalAt([], `the registry has ${bytes.byteLength} bytes, above the limit of ${registrySizeLimit} bytes`)]);
  const decoded = decode(bytes);
  if (Result.isFailure(decoded)) {
    const format = decoded.failure.find(({ pointer }) => pointer === "/format");
    return format === undefined ? decoded : failed([format]);
  }
  const { recipes, withdrawn } = decoded.success;
  const seen = new Set<string>();
  const refusals = [
    ...recipes.flatMap(({ id }, index) => {
      const repeated = seen.has(id);
      seen.add(id);
      return repeated ? [refusalAt(["recipes", index, "id"], `the id ${id} appears twice`)] : [];
    }),
    ...withdrawn.flatMap(({ from, through }, index) => (compareVersions(from, through) > 0 ? [refusalAt(["withdrawn", index, "from"], `the version ${from} is above ${through}, the last withdrawn version`)] : [])),
  ];
  return refusals.length === 0 ? decoded : failed(refusals);
};

export const withdrawnBy = <Range extends WithdrawnRange>({ withdrawn }: { readonly withdrawn: ReadonlyArray<Range> }, { id, version }: Pick<RegistryEntry, "id" | "version">): Range | undefined =>
  withdrawn.find((withdrawal) => withdrawal.id === id && compareVersions(withdrawal.from, version) <= 0 && compareVersions(version, withdrawal.through) <= 0);

const digestOf = (value: Json) => createHash("sha256").update(canonicalJson(value)).digest("hex");

export const signInDigest = (recipe: CompiledRecipe): string => {
  const origin = recipe.operations.get(recipe.document.auth.probe)?.origin ?? "";
  return digestOf(probePartsOf(recipe, origin) ?? null);
};

export const answerDigest = (recipe: CompiledRecipe, operation: CompiledOperation): string => digestOf(answerPartsOf(recipe, operation));

export const pageDigest = ({ origin, declaration: { path, request = {}, page } }: CompiledPage): string => digestOf({ origin, path, request, page });

export interface SavedSignIn {
  readonly origins: ReadonlyArray<string>;
  readonly digests: ReadonlyArray<string>;
}

export type SignInChange =
  | { readonly _tag: "SignInMissing" }
  | { readonly _tag: "OriginAdded"; readonly origin: string }
  | { readonly _tag: "OriginRemoved"; readonly origin: string }
  | { readonly _tag: "SignInRequestChanged"; readonly saved: ReadonlyArray<string>; readonly digest: string };

export const signInCheck = (recipe: CompiledRecipe, sameId: ReadonlyArray<string>, saved: SavedSignIn): ReadonlyArray<SignInChange> => {
  if (recipe.document.auth.kind === "anonymous") return [{ _tag: "SignInMissing" }];
  const origins = [...recipe.origins.keys()];
  const digest = signInDigest(recipe);
  return [
    ...origins.filter((origin) => !saved.origins.includes(origin)).map((origin): SignInChange => ({ _tag: "OriginAdded", origin })),
    ...saved.origins.filter((origin) => !origins.includes(origin)).map((origin): SignInChange => ({ _tag: "OriginRemoved", origin })),
    ...(saved.digests.some((held) => held === digest || sameId.includes(held)) ? [] : [{ _tag: "SignInRequestChanged", saved: saved.digests, digest } as const]),
  ];
};

type Effect = "read" | "write";

export type NameChange =
  | { readonly _tag: "ToolMissing"; readonly tool: string }
  | { readonly _tag: "ToolEffectChanged"; readonly tool: string; readonly from: Effect; readonly to: Effect }
  | { readonly _tag: "OperationEffectChanged"; readonly operation: string; readonly from: Effect; readonly to: Effect }
  | { readonly _tag: "PressEffectChanged"; readonly press: string; readonly from: Effect; readonly to: Effect }
  | { readonly _tag: "WriteOperationChanged"; readonly tool: string; readonly from: string; readonly to: string }
  | { readonly _tag: "WriteFieldChanged" | "WriteFieldRequired"; readonly tool: string; readonly field: string }
  | { readonly _tag: "RoleClassChanged" | "RoleRouteChanged"; readonly tool: string; readonly role: string; readonly from: string; readonly to: string }
  | { readonly _tag: "ToolClassAdded" | "ToolClassRemoved"; readonly tool: string; readonly class: string }
  | { readonly _tag: "ToolRouteAdded"; readonly tool: string; readonly route: string }
  | { readonly _tag: "ClassMissing"; readonly class: string }
  | { readonly _tag: "ClassWindowChanged"; readonly class: string; readonly from: Window; readonly to: Window }
  | { readonly _tag: "RouteMissing"; readonly route: string }
  | { readonly _tag: "NewOrigin"; readonly origin: string };

type Window = RecipeDocument["limits"]["classes"][string]["window"];

const own = <V>(record: { readonly [name: string]: V }, name: string): V | undefined => (Object.hasOwn(record, name) ? record[name] : undefined);

interface ToolBinding {
  readonly role: string;
  readonly id: string;
  readonly declaration: Pick<Operation, "class" | "furtherClasses" | "route" | "input" | "effect">;
}

type Bindings = ReadonlyArray<ToolBinding>;

const bindingsOfTask = ({ operations, pages, presses }: CompiledRecipe, task: Task): Bindings => {
  const visited = task.kind === "page" ? [["page", task.page] as const] : task.kind === "sections" ? Object.entries(task.sections).map(([name, { page }]) => [`section ${name}`, page] as const) : [];
  const charged = task.kind === "sections" && task.class !== undefined ? { class: task.class } : {};
  const pressed = task.kind === "press" ? presses.get(task.press) : undefined;
  return [
    ...rolesOf(task).flatMap(([role, id]) => {
      const operation = operations.get(id);
      return operation === undefined ? [] : [{ role, id, declaration: operation.declaration }];
    }),
    ...visited.flatMap(([role, id]) => {
      const page = pages.get(id);
      return page === undefined ? [] : [{ role, id, declaration: { ...page.declaration, ...charged, effect: "read" as const } }];
    }),
    ...(task.kind === "press" && pressed !== undefined ? [{ role: "press", id: task.press, declaration: pressed.declaration }] : []),
  ];
};

const bindingsOf = (recipe: CompiledRecipe, tool: Tool): Bindings =>
  tasksOf(tool).flatMap((task, index) => bindingsOfTask(recipe, task).map((binding) => (index === 0 ? binding : { ...binding, role: `given ${binding.role}` })));

const fieldsOf = (bindings: Bindings, { aliases = {} }: Tool): ReadonlyMap<string, ReadonlyArray<string>> =>
  new Map(bindings.flatMap(({ declaration }) => declaredOf(declaration.input)).map((field) => [field, Object.entries(aliases).flatMap(([alias, named]) => (named === field ? [alias] : []))]));

const requiredIn = (bindings: Bindings) => new Set(bindings.flatMap(({ declaration }) => requiredOf(declaration.input)));

const writeChanges = (tool: string, [before, left]: readonly [Tool, Bindings], [after, right]: readonly [Tool, Bindings]): ReadonlyArray<NameChange> => {
  const [from, to] = [left, right].map((bindings) => bindings.find(({ declaration }) => declaration.effect === "write")?.id);
  if (from === undefined && to === undefined) return [];
  if (from === undefined) return [{ _tag: "ToolEffectChanged", tool, from: "read", to: "write" }];
  if (to === undefined) return [{ _tag: "ToolEffectChanged", tool, from: "write", to: "read" }];
  const [fields, required] = [fieldsOf(right, after), requiredIn(left)];
  return [
    ...(from === to ? [] : [{ _tag: "WriteOperationChanged", tool, from, to } as const]),
    ...[...fieldsOf(left, before)].flatMap(([field, aliases]): ReadonlyArray<NameChange> => (sameJson(fields.get(field) ?? null, aliases) ? [] : [{ _tag: "WriteFieldChanged", tool, field }])),
    ...[...requiredIn(right)].filter((field) => !required.has(field)).map((field): NameChange => ({ _tag: "WriteFieldRequired", tool, field })),
  ];
};

const classesOf = ({ class: main, furtherClasses }: ToolBinding["declaration"]) => [main, ...(furtherClasses ?? [])];

const added = (used: ReadonlyArray<string>, names: ReadonlyArray<string>) => [...new Set(names)].filter((name) => !used.includes(name));

const newNames = (tool: string, left: Bindings, classes: ReadonlyArray<string>, routes: ReadonlyArray<string>): ReadonlyArray<NameChange> => [
  ...added(left.flatMap(({ declaration }) => classesOf(declaration)), classes).map((name): NameChange => ({ _tag: "ToolClassAdded", tool, class: name })),
  ...added(left.map(({ declaration }) => declaration.route), routes).map((route): NameChange => ({ _tag: "ToolRouteAdded", tool, route })),
];

const sameRole = (one: ToolBinding, other: ToolBinding) => one.role === other.role;

const bothWrite = (one: ToolBinding, other: ToolBinding) => one.declaration.effect === "write" && other.declaration.effect === "write";

const roleChanges = (tool: string, left: Bindings, right: Bindings, isSame: (one: ToolBinding, other: ToolBinding) => boolean): ReadonlyArray<NameChange> => {
  const isKnown = (binding: ToolBinding) => left.some((other) => isSame(other, binding));
  return [
    ...left.flatMap((binding): ReadonlyArray<NameChange> => {
      const { role, declaration: before } = binding;
      const after = right.find((other) => isSame(binding, other))?.declaration;
      if (after === undefined) return [];
      return [
        ...(before.class === after.class ? [] : [{ _tag: "RoleClassChanged", tool, role, from: before.class, to: after.class } as const]),
        ...(before.route === after.route ? [] : [{ _tag: "RoleRouteChanged", tool, role, from: before.route, to: after.route } as const]),
      ];
    }),
    ...newNames(
      tool,
      left,
      right.flatMap((binding) => (isKnown(binding) ? (binding.declaration.furtherClasses ?? []) : classesOf(binding.declaration))),
      right.flatMap((binding) => (isKnown(binding) ? [] : [binding.declaration.route])),
    ),
    ...added(
      right.flatMap(({ declaration }) => classesOf(declaration)),
      left.flatMap(({ declaration }) => declaration.furtherClasses ?? []),
    ).map((name): NameChange => ({ _tag: "ToolClassRemoved", tool, class: name })),
  ];
};

const originsOf = ({ operations, pages, presses }: CompiledRecipe) => new Set([...operations.values(), ...pages.values(), ...presses.values()].map(({ origin }) => origin));

const limitChanges = ({ document: { limits: before } }: CompiledRecipe, { document: { limits: after } }: CompiledRecipe): ReadonlyArray<NameChange> => [
  ...Object.entries(before.classes).flatMap(([name, { window: from }]): ReadonlyArray<NameChange> => {
    const to = own(after.classes, name)?.window;
    if (to === undefined) return [{ _tag: "ClassMissing", class: name }];
    return from === to ? [] : [{ _tag: "ClassWindowChanged", class: name, from, to }];
  }),
  ...Object.keys(before.routes).flatMap((route): ReadonlyArray<NameChange> => (Object.hasOwn(after.routes, route) ? [] : [{ _tag: "RouteMissing", route }])),
];

export const nameCheck = (released: CompiledRecipe, candidate: CompiledRecipe): ReadonlyArray<NameChange> => [
  ...Object.entries(released.document.tools).flatMap(([tool, before]): ReadonlyArray<NameChange> => {
    const after = own(candidate.document.tools, tool);
    if (after === undefined) return [{ _tag: "ToolMissing", tool }];
    const [left, right] = [bindingsOf(released, before), bindingsOf(candidate, after)];
    return [...writeChanges(tool, [before, left], [after, right]), ...roleChanges(tool, left, right, before.task.kind === after.task.kind ? sameRole : bothWrite)];
  }),
  ...[...released.operations].flatMap(([operation, { declaration }]): ReadonlyArray<NameChange> => {
    const [from, to] = [declaration.effect, candidate.operations.get(operation)?.declaration.effect];
    return to === undefined || from === to ? [] : [{ _tag: "OperationEffectChanged", operation, from, to }];
  }),
  ...[...released.presses].flatMap(([press, { declaration }]): ReadonlyArray<NameChange> => {
    const [from, to] = [declaration.effect, candidate.presses.get(press)?.declaration.effect];
    return to === undefined || from === to ? [] : [{ _tag: "PressEffectChanged", press, from, to }];
  }),
  ...limitChanges(released, candidate),
  ...[...originsOf(candidate)].filter((origin) => !originsOf(released).has(origin)).map((origin): NameChange => ({ _tag: "NewOrigin", origin })),
];
