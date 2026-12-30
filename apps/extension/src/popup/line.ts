import type { State } from "../state.ts";

const updates = {
  desktop: "Update the OwnMCP desktop app.",
  extension: "Update the OwnMCP extension.",
} as const;

const siteOf = ({ tab, isWide, isWithheld }: State) => {
  if (tab === undefined) return "This page has no site to release.";
  if (tab.isReleased) return `${tab.origin} is released.`;
  if (isWithheld) return `Chrome withholds ${tab.origin}. Turn it on under "Site access" on Chrome's page for this extension.`;
  if (isWide) return `Chrome allows all sites, and ${tab.origin} still has to be released here.`;
  return `${tab.origin} is not released.`;
};

export const lineOf = (state: State) =>
  [state.connection === "ready" ? "Desktop app connected." : "Desktop app connection unavailable.", ...(state.update === null ? [] : [updates[state.update]]), siteOf(state)].join(" ");
