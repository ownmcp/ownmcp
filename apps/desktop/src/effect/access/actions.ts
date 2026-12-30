import type { IntegrationAction } from "@ownmcp.dev/contracts/grant";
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
  const best = [...counts].reduce<readonly [string, number] | null>((top, next) => (top === null || next[1] > top[1] ? next : top), null);
  return best !== null && best[1] * 2 > actions.length ? best[0] : null;
};

export const ownOrigins = (action: IntegrationAction, common: string | null) => action.origins.filter((origin) => origin !== common).map(siteOf);

export const touches = (action: IntegrationAction) => {
  const labels = action.entities.map((entity) => entity.label ?? entity.id);
  return labels.length === 0 ? "Other data" : labels.join(", ");
};

export const matches = (action: IntegrationAction, query: string) => {
  const needle = query.trim().toLowerCase();
  return needle === "" || [action.name, actionTitle(action.name), touches(action), ...action.entities.map((entity) => entity.id)].some((text) => text.toLowerCase().includes(needle));
};
