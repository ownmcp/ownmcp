import type { ReadTool, ToolDefinition, View } from "@ownmcp.dev/core/tool";
import type { CompiledRecipe } from "@ownmcp.dev/format/document";
import { endpoint } from "@ownmcp.dev/views/endpoint";
import { buildView, rejectionOf } from "@ownmcp.dev/views/view";
import { Result } from "effect";

export type RefusedView = { readonly entity: string; readonly reason: string };

export type RecipeViews = { readonly built: ReadonlyMap<string, View>; readonly refused: ReadonlyArray<RefusedView> };

const known = new WeakMap<CompiledRecipe, RecipeViews>();

const recipes = new WeakMap<View, CompiledRecipe>();

export const recipeOfView = (view: View) => recipes.get(view);

export const viewsOf = (recipe: CompiledRecipe): RecipeViews => {
  const held = known.get(recipe);
  if (held !== undefined) return held;
  const { id, views = {} } = recipe.document;
  const built = new Map<string, View>();
  const refused: Array<RefusedView> = [];
  for (const [entity, { html, css = "", bindings = {} }] of Object.entries(views)) {
    const view = rejectionOf(() => buildView({ recipe: id, template: html, css, bindings }, endpoint));
    if (Result.isSuccess(view)) built.set(entity, { name: entity, read: view.success.read, meta: view.success.meta, refusal: view.success.refusal });
    else refused.push({ entity, reason: view.failure });
  }
  for (const view of built.values()) recipes.set(view, recipe);
  const made = { built, refused };
  known.set(recipe, made);
  return made;
};

const entityOf = ({ document }: CompiledRecipe, name: string) => {
  const task = document.tools[name]?.task;
  const last = task?.kind === "single" ? task.operation : task?.kind === "lookupThenRead" ? task.read : undefined;
  return last === undefined ? undefined : document.operations[last]?.output.entity;
};

const isRead = (definition: ToolDefinition): definition is ReadTool => definition.annotations.readOnlyHint;

export const withView =
  (recipe: CompiledRecipe) =>
  (definition: ToolDefinition): ToolDefinition => {
    const entity = entityOf(recipe, definition.name);
    const view = entity === undefined ? undefined : viewsOf(recipe).built.get(entity);
    return view === undefined || !isRead(definition) ? definition : { ...definition, view };
  };
