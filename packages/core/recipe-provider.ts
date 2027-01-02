import type { ToolResultError } from "@ownmcp.dev/contracts/errors";
import type { RowAttribution } from "@ownmcp.dev/contracts/result";
import { partOf, spentClasses, type ToolSummary } from "@ownmcp.dev/format/summary";
import { Effect, Result, type Schema } from "effect";
import { listPaged, listThenDetail, lookupThenRead, type PageRole, readPage, type Role, type SessionExecutor, single, tokenThenWrite, type WriteRole } from "./executor.ts";
import { liveThenWrite, type LiveThenWrite } from "./change-task.ts";
import { type PressRole, pressThenProve, type PressThenProve, readPress } from "./page-press.ts";
import type { Admission, RoleReservation, SpentClasses } from "./journal.ts";
import type { Operation, ReadFailure, WriteOperation } from "./kernel.ts";
import type { EntityRef, MirrorRule } from "./mirror-answers.ts";
import type { Paged, PageRule } from "./mirror-pages.ts";
import type { PagesRead } from "./page-read.ts";
import type { JsonObject, ToolDefinition, WriteTool } from "./tool.ts";

type Json = Schema.Json;

export type Allowance = { readonly invocation: number; readonly roles: { readonly [operation: string]: number } };

export type ReadTask =
  | { readonly kind: "single"; readonly read: Role<Json, Json> }
  | { readonly kind: "listPaged"; readonly list: Role<Json, Paged>; readonly pages?: PageRule }
  | { readonly kind: "lookupThenRead"; readonly lookup: Role<Json, unknown>; readonly read: Role<unknown, Json> }
  | { readonly kind: "listThenDetail"; readonly list: Role<Json, ReadonlyArray<unknown>>; readonly detail: Role<unknown, Json>; readonly cap: number }
  | { readonly kind: "page"; readonly page: PageRole<Json, Json> }
  | { readonly kind: "form"; readonly form: PressRole<Json, Json> }
  | { readonly kind: "pages"; readonly read: PagesRead };

export type LiveWriteTask = { readonly kind: "write" } & LiveThenWrite<Json, Json>;

export type PressedTask = { readonly kind: "press" } & PressThenProve<Json>;

export type WriteTask = {
  readonly kind: "tokenThenWrite";
  readonly live: Role<Json, string>;
  readonly token: Role<Json, unknown>;
  readonly write: WriteRole<{ readonly input: Json; readonly token: unknown }, Json>;
  readonly target: (input: Json) => string;
};

type Bound<Task> = Pick<Admission, "operation" | "origin" | "class" | "route" | "weight"> & {
  readonly output: Schema.Codec<unknown, JsonObject>;
  readonly allowance: Allowance;
  readonly task: Task;
  readonly summary?: ToolSummary;
  readonly screen?: (input: Json) => Result.Result<void, ToolResultError>;
  readonly signedOut?: boolean;
};

export type ReadBinding = Bound<ReadTask> & { readonly mirror?: MirrorRule; readonly rows?: (value: Json) => ReadonlyArray<RowAttribution>; readonly given?: { readonly sets: (input: Json) => boolean; readonly binding: ReadBinding } };

type Changing<Task> = Bound<Task> & Pick<WriteOperation, "invalidates" | "canonical">;

export type WriteBinding = Changing<WriteTask>;

type Ruled = Pick<WriteOperation, "repeatable" | "keyed" | "apart">;

export type LiveWriteBinding = Changing<LiveWriteTask> & Ruled;

export type PressBinding = Changing<PressedTask> & Ruled;

type ChangingBinding = WriteBinding | LiveWriteBinding | PressBinding;

export type Binding = ReadBinding | ChangingBinding;

export type Bindings<Tools extends ToolDefinition> = { readonly [T in Tools as T extends WriteTool ? T["name"] : never]: ChangingBinding } & {
  readonly [T in Tools as T extends WriteTool ? never : T["name"]]?: ReadBinding;
};

const reservationsOf = (binding: Bound<unknown>): ReadonlyArray<RoleReservation> =>
  binding.summary === undefined
    ? [{ role: "operation", operation: binding.operation, class: binding.class, route: binding.route, weight: binding.weight, multiplicity: 1, attempts: binding.allowance.invocation, handoffs: binding.allowance.invocation }]
    : binding.summary.roles.flatMap((role) => {
        const shared = { operation: role.operation, route: role.route, weight: role.weight, multiplicity: role.multiplicity };
        return [
          { ...shared, role: role.role, class: role.class, attempts: role.maxOriginRequests, handoffs: role.maxHandoffs },
          ...(role.furtherClasses ?? []).map((name) => ({ ...shared, role: `${role.role}+${name}`, class: name, attempts: 0, handoffs: 0 })),
        ];
      });

const nothingReserved: ToolResultError = { _tag: "RateLimited", reason: "requestAllowance" };

const planOf = (binding: Bound<unknown>): Result.Result<Operation["plan"], ToolResultError> => {
  const [first, ...rest] = reservationsOf(binding);
  return first === undefined ? Result.fail(nothingReserved) : Result.succeed([first, ...rest]);
};

const spentOf = (summary: ToolSummary) => (performed: ReadonlyMap<string, number>): SpentClasses =>
  spentClasses(summary, new Map(summary.roles.map(({ role }) => [role, performed.get(role) ?? 0])));

const readTask = (task: Exclude<ReadTask, { readonly kind: "pages" }>, input: Json): Effect.Effect<Paged, ReadFailure, SessionExecutor> => {
  switch (task.kind) {
    case "single":
      return Effect.map(single(task.read, input), (value) => ({ value }));
    case "listPaged":
      return listPaged(task.list, input);
    case "lookupThenRead":
      return Effect.map(lookupThenRead(task.lookup, task.read, input), (value) => ({ value }));
    case "listThenDetail":
      return Effect.map(listThenDetail(task.list, task.detail, task.cap, input), (items) => ({ value: { items } }));
    case "page":
      return Effect.map(readPage(task.page, input), (value) => ({ value }));
    case "form":
      return Effect.map(readPress(task.form, input), (value) => ({ value }));
  }
};

export const isWrite = (binding: Binding): binding is ChangingBinding => binding.task.kind === "tokenThenWrite" || binding.task.kind === "write" || binding.task.kind === "press";

export const operationOf = (binding: Binding): Result.Result<Operation, ToolResultError> => Result.map(planOf(binding), (plan) => plannedAs(binding, plan));

const plannedAs = (binding: Binding, plan: Operation["plan"]): Operation => {
  const bounds = { requests: binding.allowance.invocation, calls: 0, operations: binding.allowance.roles };
  const spent = binding.summary === undefined ? {} : { spent: spentOf(binding.summary) };
  if (isWrite(binding)) {
    const { allowance, summary, task, ...shared } = binding;
    const common = { ...shared, ...spent, effect: "write", plan, bounds } as const;
    if (task.kind === "press") return { ...common, needs: () => [shared.operation], write: (content, handoff) => pressThenProve(task, content, handoff) };
    if (task.kind === "write") {
      const { live } = task;
      return { ...common, needs: (content) => [...(live === undefined ? [] : [live.request(content).operation]), shared.operation], write: (content, handoff) => liveThenWrite(task, content, handoff) };
    }
    const { live, token, write, target } = task;
    return {
      ...common,
      needs: (content) => [live.request(content).operation, token.request(content).operation, shared.operation],
      write: (content, handoff) => tokenThenWrite({ live, token, write, target: target(content) }, content, handoff),
    };
  }
  const { allowance, summary, task, ...shared } = binding;
  if (task.kind === "pages") {
    const planned = (pages: ReadonlyArray<string>) => {
      const reduced = summary === undefined ? binding : { ...binding, summary: partOf(summary, pages) };
      return Result.map(planOf(reduced), (parts) => {
        const [{ operation, class: name, route, weight }] = parts;
        return { operation, class: name, route, weight, plan: parts, ...(reduced.summary === undefined ? {} : { spent: spentOf(reduced.summary) }) };
      });
    };
    return { ...shared, ...spent, effect: "read", plan, bounds, pagesRead: { ...task.read, planned } };
  }
  const pages = task.kind === "listPaged" && task.pages !== undefined ? { pages: task.pages } : {};
  return { ...shared, ...spent, ...pages, effect: "read", plan, bounds, read: (input) => readTask(task, input) };
};
