import { Result, Schema, SchemaIssue } from "effect";
import { type CompiledOperation, type CompiledRecipe, mayChange, pagesOfTask, type RoleName, rolesOf, type Task, type Tool } from "./document.ts";

const Count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));

export const Policy = Schema.Struct({
  retries: Schema.optionalKey(
    Schema.Struct({
      operation: Schema.optionalKey(Count),
      lookup: Schema.optionalKey(Count),
      read: Schema.optionalKey(Count),
      list: Schema.optionalKey(Count),
      detail: Schema.optionalKey(Count),
      live: Schema.optionalKey(Count),
      token: Schema.optionalKey(Count),
      write: Schema.optionalKey(Count),
    }),
  ),
  transportRetries: Schema.optionalKey(Schema.Record(Schema.String, Count)),
});
export type Policy = typeof Policy.Encoded;

export type SummaryFailure =
  | { readonly _tag: "ToolMissing"; readonly tool: string }
  | { readonly _tag: "PolicyInvalid"; readonly issues: ReadonlyArray<string> }
  | { readonly _tag: "MutationRetried"; readonly tool: string; readonly role: RoleName }
  | { readonly _tag: "CountOverflow"; readonly tool: string; readonly role: RoleKey | undefined };

export type RoleKey = RoleName | `page:${string}`;

export interface RoleSummary {
  readonly role: RoleKey;
  readonly operation: string;
  readonly origin: string;
  readonly method: string;
  readonly route: string;
  readonly routeTemplate: string;
  readonly effect: "read" | "write";
  readonly class: string;
  readonly furtherClasses?: ReadonlyArray<string>;
  readonly weight: number;
  readonly classUnits: number;
  readonly multiplicity: number;
  readonly maxHandoffs: number;
  readonly maxOriginRequests: number;
}

export interface Cost {
  readonly classes: Readonly<Record<string, number>>;
  readonly routes: Readonly<Record<string, number>>;
  readonly day: number;
}

export interface EntityKind {
  readonly id: string;
  readonly label?: string;
}

export interface ToolSummary {
  readonly tool: string;
  readonly kind: Task["kind"];
  readonly group?: string;
  readonly effect: "read" | "write";
  readonly entities: ReadonlyArray<EntityKind>;
  readonly operations: ReadonlyArray<string>;
  readonly origins: ReadonlyArray<string>;
  readonly methods: ReadonlyArray<string>;
  readonly routeTemplates: ReadonlyArray<string>;
  readonly roles: ReadonlyArray<RoleSummary>;
  readonly maxHandoffs: number;
  readonly maxOriginRequests: number;
  readonly maxMutationHandoffs: number;
  readonly cost: Cost;
}

class Overflow {
  constructor(readonly role: RoleKey | undefined) {}
}

const exact = (value: number, role?: RoleKey) => {
  if (!Number.isSafeInteger(value)) throw new Overflow(role);
  return value;
};
export const pageRoleOf = (page: string) => `page:${page}` as const;

const distinct = <A>(values: ReadonlyArray<A>): ReadonlyArray<A> => [...new Set(values)];
const sum = (values: ReadonlyArray<number>) => values.reduce((total, value) => exact(total + value), 0);
const entityKindsOf = (recipe: CompiledRecipe, operations: ReadonlyArray<CompiledOperation>, task: Task): ReadonlyArray<EntityKind> =>
  distinct([
    ...(task.kind === "press" ? (recipe.presses.get(task.press)?.declaration.invalidates ?? []).map(({ entity }) => entity) : []),
    ...pagesOfTask(task).flatMap((id) => recipe.pages.get(id)?.declaration.cache?.entity ?? []),
    ...operations.flatMap(({ declaration }) => [...(declaration.output.entity === undefined ? [] : [declaration.output.entity]), ...(declaration.rows ?? []).map(({ entity }) => entity), ...(declaration.invalidates ?? []).map(({ entity }) => entity)]),
  ])
    .toSorted()
    .map((id) => {
      const label = recipe.document.entities?.[id]?.label;
      return label === undefined ? { id } : { id, label };
    });
const located = SchemaIssue.makeFormatterStandardSchemaV1();
const decodePolicy = Schema.decodeUnknownResult(Policy);

const higher = (left: Readonly<Record<string, number>>, right: Readonly<Record<string, number>>) => Object.fromEntries([...new Set([...Object.keys(left), ...Object.keys(right)])].map((name) => [name, Math.max(left[name] ?? 0, right[name] ?? 0)]));

const eitherOf = (left: ToolSummary, right: ToolSummary): ToolSummary => ({
  ...left,
  entities: [...left.entities, ...right.entities.filter(({ id }) => !left.entities.some((entity) => entity.id === id))],
  operations: distinct([...left.operations, ...right.operations]),
  origins: distinct([...left.origins, ...right.origins]),
  methods: distinct([...left.methods, ...right.methods]),
  routeTemplates: distinct([...left.routeTemplates, ...right.routeTemplates]),
  roles: [...left.roles, ...right.roles],
  maxHandoffs: Math.max(left.maxHandoffs, right.maxHandoffs),
  maxOriginRequests: Math.max(left.maxOriginRequests, right.maxOriginRequests),
  cost: { classes: higher(left.cost.classes, right.cost.classes), routes: higher(left.cost.routes, right.cost.routes), day: Math.max(left.cost.day, right.cost.day) },
});

export const summarizeTool = (recipe: CompiledRecipe, tool: string, input: unknown = {}): Result.Result<ToolSummary, SummaryFailure> => {
  const declared = Object.hasOwn(recipe.document.tools, tool) ? recipe.document.tools[tool] : undefined;
  if (declared === undefined) return Result.fail({ _tag: "ToolMissing", tool });
  const first = summarizeTask(recipe, tool, declared, input);
  return declared.given === undefined ? first : Result.flatMap(first, (left) => Result.map(summarizeTask(recipe, tool, { ...declared, task: declared.given?.task ?? declared.task }, input), (right) => eitherOf(left, right)));
};

export const summarizeTask = (recipe: CompiledRecipe, tool: string, declared: Pick<Tool, "task" | "given" | "group">, input: unknown = {}): Result.Result<ToolSummary, SummaryFailure> => {
  const decoded = decodePolicy(input, { errors: "all", onExcessProperty: "error" });
  if (Result.isFailure(decoded)) return Result.fail({ _tag: "PolicyInvalid", issues: located(decoded.failure.issue).issues.map(({ message }) => message) });
  const retries = new Map(Object.entries(decoded.success.retries ?? {}));
  const transportRetries = new Map(Object.entries(decoded.success.transportRetries ?? {}));
  const { task, group } = declared;
  const bound = rolesOf(task).flatMap(([role, id]) => {
    const operation = recipe.operations.get(id);
    return operation === undefined ? [] : [{ role, id, operation }];
  });
  const retried = bound.find(({ role, operation }) => operation.declaration.effect === "write" && (retries.get(role) ?? 0) > 0);
  if (retried !== undefined) return Result.fail({ _tag: "MutationRetried", tool, role: retried.role });
  try {
    const requested = bound.map(({ role, id, operation }): RoleSummary => {
      const { declaration } = operation;
      const multiplicity = task.kind === "listThenDetail" && role === "detail" ? task.cap : 1;
      const maxHandoffs = exact(multiplicity * (1 + (retries.get(role) ?? 0)), role);
      const repeats = Math.max(transportRetries.get(declaration.route) ?? 0, declaration.effect === "write" ? 1 : 0);
      const maxOriginRequests = exact(maxHandoffs * (1 + repeats), role);
      const classUnits = exact(declaration.weight * multiplicity, role);
      return {
        role,
        operation: id,
        origin: operation.origin,
        method: declaration.method,
        route: declaration.route,
        routeTemplate: declaration.path,
        effect: declaration.effect,
        class: declaration.class,
        ...(declaration.furtherClasses === undefined ? {} : { furtherClasses: declaration.furtherClasses }),
        weight: declaration.weight,
        classUnits,
        multiplicity,
        maxHandoffs,
        maxOriginRequests,
      };
    });
    const visited = [
      ...pagesOfTask(task).map((id) => [task.kind === "sections" ? pageRoleOf(id) : ("page" as const), id, recipe.pages.get(id)] as const),
      ...(task.kind === "press" ? [["press", task.press, recipe.presses.get(task.press)] as const] : []),
    ].flatMap(([role, id, visit]): ReadonlyArray<RoleSummary> => {
      if (visit === undefined) return [];
      const { origin, declaration } = visit;
      const maxHandoffs = exact(1 + (retries.get(role) ?? 0), role);
      return [
        {
          role,
          operation: id,
          origin,
          method: "GET",
          route: declaration.route,
          routeTemplate: declaration.path,
          effect: "effect" in declaration ? declaration.effect : "read",
          class: (task.kind === "sections" ? task.class : undefined) ?? declaration.class,
          ...(declaration.furtherClasses === undefined ? {} : { furtherClasses: declaration.furtherClasses }),
          weight: declaration.weight,
          classUnits: declaration.weight,
          multiplicity: 1,
          maxHandoffs,
          maxOriginRequests: maxHandoffs,
        },
      ];
    });
    const roles = [...requested, ...visited];
    const classes = new Map<string, number>();
    const routes = new Map<string, number>();
    for (const role of roles) {
      for (const name of [role.class, ...(role.furtherClasses ?? [])]) classes.set(name, exact((classes.get(name) ?? 0) + role.classUnits, role.role));
      routes.set(role.route, exact((routes.get(role.route) ?? 0) + role.maxOriginRequests));
    }
    const maxOriginRequests = sum(roles.map((role) => role.maxOriginRequests));
    return Result.succeed({
      tool,
      kind: task.kind,
      ...(group === undefined ? {} : { group }),
      effect: mayChange(recipe, declared) ? "write" : "read",
      entities: entityKindsOf(recipe, bound.map(({ operation }) => operation), task),
      operations: distinct(roles.map((role) => role.operation)),
      origins: distinct(roles.map((role) => role.origin)),
      methods: distinct(roles.map((role) => role.method)),
      routeTemplates: distinct(roles.map((role) => role.routeTemplate)),
      roles,
      maxHandoffs: sum(roles.map((role) => role.maxHandoffs)),
      maxOriginRequests,
      maxMutationHandoffs: sum(roles.filter((role) => role.effect === "write").map((role) => role.maxHandoffs)),
      cost: { classes: Object.fromEntries(classes), routes: Object.fromEntries(routes), day: maxOriginRequests },
    });
  } catch (error) {
    if (error instanceof Overflow) return Result.fail({ _tag: "CountOverflow", tool, role: error.role });
    throw error;
  }
};

export const summarize = (recipe: CompiledRecipe, policy: unknown = {}): Result.Result<ReadonlyArray<ToolSummary>, SummaryFailure> =>
  Result.all(Object.keys(recipe.document.tools).map((tool) => summarizeTool(recipe, tool, policy)));

export const partOf = (summary: ToolSummary, pages: ReadonlyArray<string>): ToolSummary => ({
  ...summary,
  roles: summary.roles.filter(({ role, operation }) => (role === "page" || role.startsWith(pageRoleOf("")) ? pages.includes(operation) : pages.length === 0)),
});

export const spentClasses = (summary: ToolSummary, performed: ReadonlyMap<string, number>): Readonly<Record<string, number>> => {
  const classes = new Map<string, number>();
  for (const role of summary.roles) {
    const operations = Math.min(Math.max(performed.get(role.role) ?? 0, 0), role.multiplicity);
    const units = exact(role.weight * operations, role.role);
    for (const name of [role.class, ...(role.furtherClasses ?? [])]) classes.set(name, exact((classes.get(name) ?? 0) + units, role.role));
  }
  return Object.fromEntries(classes);
};
