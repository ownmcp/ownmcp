import type { CompiledRecipe, RoleName, Task } from "./document.ts";
import { rolesOf } from "./document.ts";

export type SummaryRole = RoleName | "probe";

export interface Policy {
  readonly retries?: Partial<Record<SummaryRole, number>>;
  readonly transportRetries?: Readonly<Record<string, number>>;
}

export interface RoleSummary {
  readonly role: SummaryRole;
  readonly operation: string;
  readonly origin: string;
  readonly method: string;
  readonly route: string;
  readonly routeTemplate: string;
  readonly effect: "read" | "write";
  readonly class: string;
  readonly multiplicity: number;
  readonly maxHandoffs: number;
  readonly maxOriginRequests: number;
}

export interface Cost {
  readonly classes: Readonly<Record<string, number>>;
  readonly routes: Readonly<Record<string, number>>;
  readonly day: number;
}

export interface ToolSummary {
  readonly tool: string;
  readonly kind: Task["kind"];
  readonly effect: "read" | "write";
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

const distinct = <A>(values: ReadonlyArray<A>): ReadonlyArray<A> => [...new Set(values)];
const sum = (values: ReadonlyArray<number>) => values.reduce((total, value) => total + value, 0);

export const summarizeTool = (recipe: CompiledRecipe, tool: string, policy: Policy = {}): ToolSummary | undefined => {
  const declared = Object.hasOwn(recipe.document.tools, tool) ? recipe.document.tools[tool] : undefined;
  if (declared === undefined) return undefined;
  const { task } = declared;
  const bound = rolesOf(task);
  const writes = bound.some(([, id]) => recipe.operations.get(id)?.declaration.effect === "write");
  const sequence: ReadonlyArray<readonly [SummaryRole, string]> = writes ? [["probe", recipe.document.auth.probe], ...bound] : bound;
  const roles = sequence.flatMap(([role, id]): ReadonlyArray<RoleSummary> => {
    const operation = recipe.operations.get(id);
    if (operation === undefined) return [];
    const { declaration } = operation;
    const multiplicity = task.kind === "listThenDetail" && role === "detail" ? task.cap : 1;
    const maxHandoffs = multiplicity * (1 + (policy.retries?.[role] ?? 0));
    const maxOriginRequests = maxHandoffs * (1 + (policy.transportRetries?.[declaration.route] ?? 0));
    return [
      {
        role,
        operation: id,
        origin: operation.origin,
        method: declaration.method,
        route: declaration.route,
        routeTemplate: declaration.path,
        effect: declaration.effect,
        class: declaration.class,
        multiplicity,
        maxHandoffs,
        maxOriginRequests,
      },
    ];
  });
  const classes: Record<string, number> = {};
  const routes: Record<string, number> = {};
  for (const role of roles) {
    const weight = recipe.operations.get(role.operation)?.declaration.weight ?? 0;
    classes[role.class] = Math.max(classes[role.class] ?? 0, weight);
    routes[role.route] = (routes[role.route] ?? 0) + role.maxOriginRequests;
  }
  const maxOriginRequests = sum(roles.map((role) => role.maxOriginRequests));
  return {
    tool,
    kind: task.kind,
    effect: writes ? "write" : "read",
    operations: distinct(roles.map((role) => role.operation)),
    origins: distinct(roles.map((role) => role.origin)),
    methods: distinct(roles.map((role) => role.method)),
    routeTemplates: distinct(roles.map((role) => role.routeTemplate)),
    roles,
    maxHandoffs: sum(roles.map((role) => role.maxHandoffs)),
    maxOriginRequests,
    maxMutationHandoffs: sum(roles.filter((role) => role.effect === "write").map((role) => role.maxHandoffs)),
    cost: { classes, routes, day: maxOriginRequests },
  };
};

export const summarize = (recipe: CompiledRecipe, policy: Policy = {}): ReadonlyArray<ToolSummary> =>
  Object.keys(recipe.document.tools).flatMap((tool) => {
    const summary = summarizeTool(recipe, tool, policy);
    return summary === undefined ? [] : [summary];
  });
