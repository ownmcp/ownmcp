import { type CompiledRecipe, validateRecipe } from "@ownmcp.dev/format/document";
import { Result } from "effect";
import { recipeSource } from "../../../fixtures/site/ports.ts";

type Edits = Readonly<Record<string, unknown>>;

const source = recipeSource("recipe");

const isEdits = (value: unknown): value is Edits => typeof value === "object" && value !== null && !Array.isArray(value);

const edited = (value: unknown, [head, ...rest]: ReadonlyArray<string>, replacement: unknown): unknown => (head === undefined ? replacement : { ...(isEdits(value) ? value : {}), [head]: edited(isEdits(value) ? value[head] : undefined, rest, replacement) });

export const siteTextWith = (edits: Edits): string => JSON.stringify(Object.entries(edits).reduce((held, [at, value]) => edited(held, at.split("."), value), JSON.parse(source)));

export const siteRecipeWith = (edits: Edits): CompiledRecipe =>
  Result.match(validateRecipe(new TextEncoder().encode(siteTextWith(edits))), {
    onSuccess: (recipe) => recipe,
    onFailure: (refusals) => {
      throw new Error(refusals.map(({ pointer, reason }) => `${pointer} ${reason}`).join(", "));
    },
  });

const listed = JSON.parse(source).operations.listMessages;

const personPage = (path: string) => ({
  origin: listed.origin,
  path,
  input: { type: "object", properties: { person: { type: "string" } }, required: ["person"] },
  request: { slots: { person: { from: "input", field: "person" } } },
  class: "read",
  route: "pages",
  weight: 1,
  cache: { maxAge: 3_600, entity: "person", key: "person" },
  page: { regions: { main: { select: "main", characters: 10_000 } }, fields: { name: "main h1" } },
});

export const storedPeople: Edits = {
  pages: { person: personPage("/people/{person}"), contact: personPage("/people/{person}/contact") },
  "operations.listPeople": { ...listed, path: "/api/people/{conversation}", output: { ...listed.output, entity: "person" } },
  "entities.person": JSON.parse(source).entities.message,
  "tools.read_person": { description: "Reads the page of a person.", task: { kind: "page", page: "person" } },
  "tools.read_person_parts": {
    description: "Reads parts of a person.",
    task: { kind: "sections", head: { as: "person", input: "person", name: "name" }, sections: { contact: { description: "The contact details.", page: "contact" } }, default: ["contact"] },
  },
  "tools.list_people": { description: "Lists people.", task: { kind: "listPaged", list: "listPeople" } },
  "limits.routes.pages": { perMinute: 1_000 },
};
