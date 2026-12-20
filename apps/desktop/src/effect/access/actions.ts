import type { IntegrationAction } from "@ownmcp/contracts/grant";
import type { Action } from "./draft.ts";

export const actionTitle = (name: string) => {
  const words = name.split(/[_\s]+/).filter((word) => word !== "").join(" ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};

export const actionOf = (integration: string, offered: IntegrationAction): Action => ({ name: offered.name, effect: offered.effect, integration, label: actionTitle(offered.name), group: offered.group });

export const siteOf = (origin: string) => URL.parse(origin)?.hostname.replace(/^www\./, "") ?? origin;

export const commonOrigin = (actions: ReadonlyArray<IntegrationAction>): string | null => {
  const counts = new Map<string, number>();
  for (const origin of actions.flatMap((action) => action.origins)) counts.set(origin, (counts.get(origin) ?? 0) + 1);
  return [...counts].reduce<readonly [string, number] | null>((best, next) => (best === null || next[1] > best[1] ? next : best), null)?.[0] ?? null;
};

export const ownOrigins = (action: IntegrationAction, common: string | null) => action.origins.filter((origin) => origin !== common).map(siteOf);

export const touches = (action: IntegrationAction) => {
  const labels = action.entities.map((entity) => entity.label ?? entity.id);
  return labels.length === 0 ? "Other data" : labels.join(", ");
};

export const matches = (action: IntegrationAction, query: string) => {
  const needle = query.trim().toLowerCase();
  return needle === "" || [action.name, actionTitle(action.name), ...action.entities.flatMap((entity) => [entity.id, entity.label ?? ""])].some((text) => text.toLowerCase().includes(needle));
};
