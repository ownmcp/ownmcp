import { expect, test } from "bun:test";
import path from "node:path";
import { journalMigrations } from "@ownmcp.dev/core/journal";
import { limitMigrations } from "@ownmcp.dev/core/limit-store";
import { pointerMigrations } from "@ownmcp.dev/core/pointer-store";
import { scheduleMigrations } from "@ownmcp.dev/core/schedule-store";
import { captureMigrations } from "@ownmcp.dev/mirror/capture";
import { fenceMigrations } from "@ownmcp.dev/mirror/fence";
import { mirrorMigrations } from "@ownmcp.dev/mirror/mirror";
import { settingsMigrations } from "./daemon.ts";
import { issuerMigrations } from "./tailscale-route/issuer/migrations.ts";

const root = path.join(import.meta.dir, "..", "..", "..");
const stores = { captureMigrations, journalMigrations, fenceMigrations, mirrorMigrations, issuerMigrations, settingsMigrations };
const parts = { limitMigrations, pointerMigrations, scheduleMigrations };

test("release/stores.json names every migration of each store, so a release can compare them", async () => {
  const names = { capture: stores.captureMigrations, dispatch: stores.journalMigrations, fence: stores.fenceMigrations, mirror: stores.mirrorMigrations, registrations: stores.issuerMigrations, settings: stores.settingsMigrations };
  expect(await Bun.file(path.join(root, "release", "stores.json")).json()).toEqual(Object.fromEntries(Object.entries(names).map(([store, migrations]) => [store, Object.keys(migrations)])));
});

test("each exported list of migrations belongs to a store of release/stores.json", async () => {
  const files = ["packages/**/*.ts", "apps/engine/src/**/*.ts"].flatMap((pattern) => [...new Bun.Glob(pattern).scanSync(root)]).filter((file) => !file.includes("node_modules") && !/(?:^|[\\/])test[\\/]|\.test\.ts$/u.test(file));
  const found = (await Promise.all(files.map(async (file) => [...(await Bun.file(path.join(root, file)).text()).matchAll(/^export const (\w+Migrations)\b/gmu)].map(([, name]) => name)))).flat();
  expect(found.toSorted()).toEqual(Object.keys({ ...stores, ...parts }).toSorted());
});
