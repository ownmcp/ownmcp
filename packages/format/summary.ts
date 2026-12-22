import { Result, Schema, SchemaIssue } from "effect";
import type { CompiledOperation, CompiledRecipe, RoleName, Task } from "./document.ts";
import { rolesOf } from "./document.ts";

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
  | { readonly _tag: "CountOverflow"; readonly tool: string; readonly role: RoleName | undefined };

export interface RoleSummary {
  readonly role: RoleName;
  readonly operation: string;
  readonly origin: string;
  readonly method: string;
  readonly route: string;
  readonly routeTemplate: string;
  readonly effect: "read" | "write";
  readonly class: string;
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
  constructor(readonly role: RoleName | undefined) {}
}

const exact = (value: number, role?: RoleName) => {
  if (!Number.isSafeInteger(value)) throw new Overflow(role);
  return value;
};
const distinct = <A>(values: ReadonlyArray<A>): ReadonlyArray<A> => [...new Set(values)];
const sum = (values: ReadonlyArray<number>) => values.reduce((total, value) => exact(total + value), 0);
const entityKindsOf = (recipe: CompiledRecipe, operations: ReadonlyArray<CompiledOperation>): ReadonlyArray<EntityKind> =>
  distinct(operations.flatMap(({ declaration }) => [...(declaration.output.entity === undefined ? [] : [declaration.output.entity]), ...(declaration.rows ?? []).map(({ entity }) => entity), ...(declaration.invalidates ?? []).map(({ entity }) => entity)]))
    .toSorted()
    .map((id) => {
      const label = recipe.document.entities?.[id]?.label;
      return label === undefined ? { id } : { id, label };
    });
const located = SchemaIssue.makeFormatterStandardSchemaV1();
const decodePolicy = Schema.decodeUnknownResult(Policy);

export const summarizeTool = (recipe: CompiledRecipe, tool: string, input: unknown = {}): Result.Result<ToolSummary, SummaryFailure> => {
  const declared = Object.hasOwn(recipe.document.tools, tool) ? recipe.document.tools[tool] : undefined;
  if (declared === undefined) return Result.fail({ _tag: "ToolMissing", tool });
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
    const roles = bound.map(({ role, id, operation }): RoleSummary => {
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
        weight: declaration.weight,
        classUnits,
        multiplicity,
        maxHandoffs,
        maxOriginRequests,
      };
    });
    const classes = new Map<string, number>();
    const routes = new Map<string, number>();
    for (const role of roles) {
      classes.set(role.class, exact((classes.get(role.class) ?? 0) + role.classUnits, role.role));
      routes.set(role.route, exact((routes.get(role.route) ?? 0) + role.maxOriginRequests));
    }
    const maxOriginRequests = sum(roles.map((role) => role.maxOriginRequests));
    return Result.succeed({
      tool,
      kind: task.kind,
      ...(group === undefined ? {} : { group }),
      effect: roles.some((role) => role.effect === "write") ? "write" : "read",
      entities: entityKindsOf(recipe, bound.map(({ operation }) => operation)),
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

export const spentClasses = (summary: ToolSummary, performed: ReadonlyMap<RoleName, number>): Readonly<Record<string, number>> => {
  const classes = new Map<string, number>();
  for (const role of summary.roles) {
    const operations = Math.min(Math.max(performed.get(role.role) ?? 0, 0), role.multiplicity);
    classes.set(role.class, exact((classes.get(role.class) ?? 0) + exact(role.weight * operations, role.role), role.role));
  }
  return Object.fromEntries(classes);
};
