import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AccountNeeds, AssistantArrival, RegistryState } from "@ownmcp.dev/actions/control";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import type { Publisher } from "@ownmcp.dev/format/registry";
import { Effect } from "effect";
import type { ShellControl } from "../src/supervised.ts";
import { siteTextWith } from "./edited-recipe.ts";
import { fixtureLogo, integration } from "./platform-engine.ts";

export type PublishedEntry = { readonly id: string; readonly version: string; readonly publisher: Publisher; readonly sameId: ReadonlyArray<string>; readonly name: string; readonly logo: string; readonly recipe: string };

export type PublishedWithdrawal = { readonly id: string; readonly from: string; readonly through: string; readonly reason: string };

export const entryOf = (version: string, edits: Parameters<typeof siteTextWith>[0] = {}, sameId: ReadonlyArray<string> = []): PublishedEntry => ({ id: integration, version, publisher: { id: "fixture", name: "Fixture" }, sameId, name: "Fixture site", logo: fixtureLogo, recipe: siteTextWith({ id: integration, ...edits }) });

export const withdrawal = (from: string, through = from, id = integration): PublishedWithdrawal => ({ id, from, through, reason: "The test withdraws it." });

const refused = Effect.fail<CatalogError>({ _tag: "SettingRefused", setting: "autostart" });

export const standInRegistry = (folder: string, line = 1) => {
  mkdirSync(folder, { recursive: true });
  let asked = 0;
  const needs: Array<AccountNeeds> = [];
  const busy: Array<boolean> = [];
  const arrivals: Array<AssistantArrival> = [];
  let isOn = true;
  let state: RegistryState = { line, running: false, failure: "offline" };
  const bytesOf = (recipes: ReadonlyArray<PublishedEntry>, withdrawn: ReadonlyArray<PublishedWithdrawal>, more: object = {}) => new TextEncoder().encode(JSON.stringify({ format: 1, recipes, withdrawn, ...more }));
  const names = (bytes: Uint8Array, sha256 = createHash("sha256").update(bytes).digest("hex")) => {
    const file = path.join(folder, `${sha256}.json`);
    writeFileSync(file, bytes);
    state = { line, running: false, checkedAt: Date.now(), file: { path: file, sha256, length: bytes.byteLength } };
  };
  const shell: ShellControl = {
    present: true,
    autostart: Effect.succeed(false),
    setAutostart: () => refused,
    updates: Effect.sync(() => isOn),
    setUpdates: (enabled) => Effect.sync(() => (isOn = enabled)),
    registry: Effect.sync(() => state),
    refreshRegistry: Effect.sync(() => {
      asked += 1;
      return state;
    }),
    need: (next) => Effect.sync(() => void needs.push(next)),
    busy: (next) => Effect.sync(() => void busy.push(next)),
    arrived: (arrival) => Effect.sync(() => void arrivals.push(arrival)),
    openFolder: () => refused,
  };
  return {
    shell,
    asked: () => asked,
    needs,
    busy,
    arrivals,
    publish: (recipes: ReadonlyArray<PublishedEntry>, withdrawn: ReadonlyArray<PublishedWithdrawal> = [], more?: object) => names(bytesOf(recipes, withdrawn, more)),
    damage: (recipes: ReadonlyArray<PublishedEntry>) => names(bytesOf(recipes, []), "0".repeat(64)),
  };
};

export const absentShell: ShellControl = { present: false, autostart: refused, setAutostart: () => refused, updates: refused, setUpdates: () => refused, registry: refused, refreshRegistry: refused, need: () => refused, busy: () => refused, arrived: () => refused, openFolder: () => refused };
