import { apps } from "#fixtures";

export type Display = "window" | "full";

export type InstalledApp = { readonly id: string; readonly name: string; readonly display: Display; readonly summary: string };

export const installedApps: ReadonlyArray<InstalledApp> = apps;

export const appById = (id: string) => installedApps.find((app) => app.id === id);
