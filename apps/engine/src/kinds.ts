import { type Authorities, authorize, type CurrentTool, idOf } from "@ownmcp.dev/core/grant";
import type { CompiledOperation, CompiledRecipe, Task } from "@ownmcp.dev/format/document";
import { answerDigest } from "@ownmcp.dev/format/registry";
import { Result } from "effect";

export type Accepted = { readonly digest: string | null; readonly entity: string };

export type OpenKinds = { readonly open: ReadonlyArray<string>; readonly closed: ReadonlyArray<string>; readonly accepted: ReadonlyArray<Accepted> };

type Stored = Accepted & { readonly rows: ReadonlyArray<string> };

export type Answering = { readonly returned: ReadonlyMap<string, ReadonlyArray<string>>; readonly stored: ReadonlyArray<Stored> };

const answerOf = (task: Task) => {
  switch (task.kind) {
    case "single":
      return task.operation;
    case "lookupThenRead":
      return task.read;
    case "listPaged":
      return task.list;
    case "listThenDetail":
      return task.detail;
    case "tokenThenWrite":
      return undefined;
  }
};

const rowsOf = ({ declaration: { rows = [] } }: CompiledOperation) => rows.map(({ entity }) => entity);

const answering = new WeakMap<CompiledRecipe, Answering>();

const answeringOf = (recipe: CompiledRecipe): Answering => {
  const known = answering.get(recipe);
  if (known !== undefined) return known;
  const kindsOf = (id: string | undefined) => {
    const operation = id === undefined ? undefined : recipe.operations.get(id);
    if (operation === undefined) return [];
    const { entity } = operation.declaration.output;
    return [...(entity === undefined ? [] : [entity]), ...rowsOf(operation)];
  };
  const made: Answering = {
    returned: new Map(Object.entries(recipe.document.tools).map(([name, { task }]) => [name, kindsOf(answerOf(task))])),
    stored: [...recipe.operations.values()].flatMap((operation) => {
      const { entity } = operation.declaration.output;
      return entity === undefined ? [] : [{ digest: answerDigest(recipe, operation), entity, rows: rowsOf(operation) }];
    }),
  };
  answering.set(recipe, made);
  return made;
};

const withoutHidden = (open: ReadonlySet<string>, stored: ReadonlyArray<Stored>): ReadonlySet<string> => {
  const hiding = new Set(stored.flatMap(({ entity, rows }) => (rows.some((kind) => !open.has(kind)) ? [entity] : [])));
  return open.isDisjointFrom(hiding) ? open : withoutHidden(open.difference(hiding), stored);
};

export const openKindsIn = (current: Authorities, account: string, { returned, stored }: Answering): OpenKinds => {
  const integrations = new Set(current.accounts.flatMap((resource) => (idOf(resource) === account ? [resource.integration] : [])));
  const reads = current.tools.filter(({ effect, integration }) => effect === "read" && integrations.has(integration));
  const kindsOf = (tools: ReadonlyArray<CurrentTool>) => new Set(tools.flatMap(({ name }) => returned.get(name) ?? []));
  const open = withoutHidden(kindsOf(reads.filter(({ name }) => Result.isSuccess(authorize(current, { tool: name, account })))), stored);
  return {
    open: [...open].toSorted(),
    closed: [...kindsOf(reads).difference(open)].toSorted(),
    accepted: stored.flatMap(({ digest, entity }) => (open.has(entity) ? [{ digest, entity }] : [])),
  };
};

export const openKinds = (current: Authorities, account: string, recipe: CompiledRecipe): OpenKinds => openKindsIn(current, account, answeringOf(recipe));
