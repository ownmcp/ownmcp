import { pointerOf } from "@ownmcp.dev/contracts/errors";
import type { RecipeDocument, Task } from "./document.ts";

export const partNames = ["page", "sections", "write", "press", "form", "exclusive_session", "unique", "refused", "empty", "repeatable", "furtherClasses", "apartSeconds", "notFound"] as const;

export interface Part {
  readonly name: (typeof partNames)[number];
  readonly pointer: string;
}

const taskParts = ["page", "sections", "write", "press"] as const;
const isNewTask = (task: Task): task is Extract<Task, { readonly kind: (typeof taskParts)[number] }> => taskParts.some((kind) => kind === task.kind);

export const partsOf = ({ operations, pages = {}, presses = {}, tools, limits, notFound }: RecipeDocument): ReadonlyArray<Part> => {
  const part = (used: boolean, name: Part["name"], path: ReadonlyArray<string | number>): ReadonlyArray<Part> => (used ? [{ name, pointer: pointerOf(path) }] : []);
  const visits = { pages, presses };
  return [
    ...Object.entries(tools).flatMap(([tool, { task, given }]) => [
      ...(isNewTask(task) ? part(true, task.kind, ["tools", tool, "task"]) : []),
      ...(given !== undefined && isNewTask(given.task) ? part(true, given.task.kind, ["tools", tool, "given", "task"]) : []),
    ]),
    ...Object.entries(operations).flatMap(([id, { condition, request, outcomes = [], repeatable, furtherClasses }]) => [
      ...part(condition === "exclusive_session", "exclusive_session", ["operations", id, "condition"]),
      ...Object.entries(request?.slots ?? {}).flatMap(([name, { from }]) => part(from === "unique", "unique", ["operations", id, "request", "slots", name])),
      ...outcomes.flatMap(({ outcome, empty }, index) => [...part(outcome === "refused", "refused", ["operations", id, "outcomes", index]), ...part(empty === true, "empty", ["operations", id, "outcomes", index])]),
      ...part(repeatable === true, "repeatable", ["operations", id, "repeatable"]),
      ...part(furtherClasses !== undefined, "furtherClasses", ["operations", id, "furtherClasses"]),
    ]),
    ...(["pages", "presses"] as const).flatMap((kind) => Object.entries(visits[kind]).flatMap(([id, { furtherClasses }]) => part(furtherClasses !== undefined, "furtherClasses", [kind, id, "furtherClasses"]))),
    ...Object.entries(presses).flatMap(([id, { form, repeatable }]) => [...part(form !== undefined, "form", ["presses", id, "form"]), ...part(repeatable === true, "repeatable", ["presses", id, "repeatable"])]),
    ...Object.entries(limits.classes).flatMap(([name, { apartSeconds }]) => part(apartSeconds !== undefined, "apartSeconds", ["limits", "classes", name, "apartSeconds"])),
    ...part(notFound !== undefined, "notFound", ["notFound"]),
  ];
};
