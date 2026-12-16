export type Display = "window" | "full";

export type InstalledApp = { readonly id: string; readonly name: string; readonly display: Display; readonly summary: string };

export const installedApps: ReadonlyArray<InstalledApp> = [
  { id: "follow-ups", name: "Follow-ups", display: "window", summary: "Replies you still owe, sorted by age." },
  { id: "board", name: "Board", display: "full", summary: "Open threads as cards in three columns." },
];

export const appById = (id: string) => installedApps.find((app) => app.id === id);
