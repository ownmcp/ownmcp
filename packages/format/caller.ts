import { Result } from "effect";
import type { ReplayCase } from "./cases.ts";
import { type CompiledRecipe, rolesOf } from "./document.ts";
import { isObject, toolInputOf } from "./input.ts";
import { cursorOf } from "./replay.ts";
import { buildRequest } from "./request.ts";
import type { Json } from "./source.ts";

export type Call = { readonly _tag: "Accepted" } | { readonly _tag: "Refused"; readonly reason: string };

const accepted: Call = { _tag: "Accepted" };
const refused = (reason: string): Call => ({ _tag: "Refused", reason });

export const callOf = (recipe: CompiledRecipe, replayCase: ReplayCase): Call => {
  const tool = Object.hasOwn(recipe.document.tools, replayCase.tool) ? recipe.document.tools[replayCase.tool] : undefined;
  if (tool === undefined) return refused("the tool is missing");
  const { task } = tool;
  const input = toolInputOf(recipe, task, replayCase.input);
  if (Result.isFailure(input)) return refused("the tool refuses the input");
  if (replayCase.continuation !== undefined && task.kind !== "listPaged") return refused("the tool takes no continuation");
  const cursor = task.kind === "listPaged" ? cursorOf(task.list, replayCase.continuation) : Result.succeed(undefined);
  if (Result.isFailure(cursor)) return refused("the tool refuses the continuation");
  for (const [role, id] of rolesOf(task)) {
    const operation = recipe.operations.get(id);
    if (operation === undefined) return refused(`the operation ${id} is missing`);
    const { declaration } = operation;
    const declared = isObject(declaration.input) && isObject(declaration.input["properties"]) ? Object.keys(declaration.input["properties"]) : [];
    const slots = declaration.request?.slots ?? {};
    const valueOf = (name: string): Json | undefined => {
      const slot = Object.hasOwn(slots, name) ? slots[name] : undefined;
      if (slot === undefined) return declaration.paging?.kind === "cursor" && declaration.paging.slot === name ? cursor.success : undefined;
      if (slot.from !== "input") return slot.from;
      return declared.includes(slot.field) && Object.hasOwn(input.success, slot.field) ? (input.success[slot.field] ?? null) : undefined;
    };
    const built = buildRequest(declaration, operation.origin, valueOf);
    if (Result.isFailure(built)) return refused(built.failure._tag === "MissingSlot" ? `the ${role} request lacks the slot ${built.failure.slot}` : `the ${role} route is refused`);
  }
  return accepted;
};
