import type { RegistryShown } from "@ownmcp.dev/contracts/grant";
import type { Known } from "./connecting.ts";

export type Failure = NonNullable<RegistryShown["failure"]>;

export type Lack = { readonly _tag: "Loading" } | { readonly _tag: "Failed"; readonly failure: Failure | null } | { readonly _tag: "NeedsUpdate" } | { readonly _tag: "SwitchedOff"; readonly returnsWith: "recipe" | "app" };

type Read = Pick<Known, "sites" | "registry">;

type Site = { readonly integration: string; readonly label: string; readonly logo: string };

export const isLoading = (registry: Known["registry"]) => registry !== null && registry.checkedAt === undefined && registry.failure === undefined;

const missing = ({ sites, registry }: Read) =>
  (registry?.integrations ?? []).filter(({ integration, version }) => version === undefined && sites?.some((held) => held.integration === integration) !== true);

const signsIn = ({ auth }: { readonly auth?: string }) => auth !== "anonymous";

export const installedSites = ({ sites }: Pick<Read, "sites">): ReadonlyArray<Site> => (sites ?? []).filter(signsIn);

const siteOf = ({ integration, label, logo = "" }: RegistryShown["integrations"][number]): Site => ({ integration, label, logo });

export const listedSites = (known: Read): ReadonlyArray<Site> => [...installedSites(known), ...missing(known).filter(signsIn).map(siteOf)].toSorted((left, right) => left.label.localeCompare(right.label));

export const siteIn = (known: Read, integration: string): Site | null => known.sites?.find((held) => held.integration === integration) ?? missing(known).map(siteOf).find((held) => held.integration === integration) ?? null;

export const asksInSteps = ({ sites, registry }: Read, integration: string) =>
  (sites?.find((held) => held.integration === integration) ?? registry?.integrations.find((held) => held.integration === integration))?.auth === "steps";

export const lackOf = ({ sites, registry }: Read, integration: string): Lack | null => {
  const site = sites?.find((held) => held.integration === integration);
  if (site?.switchedOff === true) return { _tag: "SwitchedOff", returnsWith: "app" };
  const entry = registry?.integrations.find((held) => held.integration === integration);
  if (registry === null || entry?.version !== undefined || site !== undefined) return null;
  if (entry?.needsNewerApp === true) return { _tag: "NeedsUpdate" };
  if (entry?.switchedOff === true) return { _tag: "SwitchedOff", returnsWith: "recipe" };
  return isLoading(registry) ? { _tag: "Loading" } : { _tag: "Failed", failure: registry.failure ?? null };
};

export const listState = (known: Read): "listed" | "loading" | "failed" | "empty" => {
  if (installedSites(known).length > 0) return "listed";
  if (isLoading(known.registry)) return "loading";
  if (known.registry?.failure !== undefined) return "failed";
  return listedSites(known).length > 0 ? "listed" : "empty";
};

export const onlySite = (known: Read) => {
  const [only, ...others] = listedSites(known);
  return only !== undefined && others.length === 0 && known.registry?.failure === undefined && lackOf(known, only.integration) === null ? only : null;
};
