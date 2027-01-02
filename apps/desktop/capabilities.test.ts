import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import path from "node:path";

const commands = ["links", "links_applied", "shown", "device_name", "phases", "phases_close", "restart", "rpc_open", "rpc_send", "rpc_close", "engine_front", "claude_open", "claude_show", "updates", "updates_close", "update_install", "update_retry", "place_open"].map((command) => `allow-${command.replaceAll("_", "-")}`);

const granted = ["core:window:allow-start-dragging", ...commands];

const shell = path.join(import.meta.dir, "src-tauri");

const identifierOf = (permission: unknown) => (typeof permission === "string" ? permission : typeof permission === "object" && permission !== null && "identifier" in permission ? String(permission.identifier) : String(permission));

test("the interface holds exactly its eighteen commands and the window drag", async () => {
  const files = readdirSync(path.join(shell, "capabilities")).filter((file) => file.endsWith(".json"));
  const capabilities = await Promise.all(files.map((file) => Bun.file(path.join(shell, "capabilities", file)).json()));
  const held = capabilities.flatMap((capability: { permissions: unknown[] }) => capability.permissions.map(identifierOf));
  const config = await Bun.file(path.join(shell, "tauri.conf.json")).json();
  expect({ held: held.toSorted(), inline: config.app.security.capabilities ?? [], global: config.app.withGlobalTauri ?? false, files }).toEqual({
    held: granted.toSorted(),
    inline: [],
    global: false,
    files: ["main.json"],
  });
});

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

const isObject = (value: Json | undefined): value is { readonly [key: string]: Json } => typeof value === "object" && value !== null && !Array.isArray(value);

const mergePatch = (target: Json | undefined, patch: Json): Json => {
  if (!isObject(patch)) return patch;
  const merged: Record<string, Json> = isObject(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete merged[key];
    else merged[key] = mergePatch(merged[key], value);
  }
  return merged;
};

const fontSources = (config: Json) => {
  const security = isObject(config) && isObject(config["app"]) ? config["app"]["security"] : undefined;
  const csp = isObject(security) ? security["csp"] : undefined;
  return typeof csp === "string"
    ? csp
        .split(";")
        .map((directive) => directive.trim().split(/\s+/))
        .filter(([name]) => name === "font-src")
        .map(([, ...sources]) => sources)
    : csp;
};

test("the packaged builds load fonts only from the app origin, and Geist only from the bundled file", async () => {
  const base: Json = await Bun.file(path.join(shell, "tauri.conf.json")).json();
  const release: Json = await Bun.file(path.join(shell, "tauri.release.json")).json();
  expect([base, mergePatch(base, release)].map(fontSources)).toEqual([[["'self'"]], [["'self'"]]]);
  const css = await Bun.file(path.join(import.meta.dir, "src/effect/app.css")).text();
  const geist = [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map(([, body]) => body ?? "").filter((body) => /font-family:\s*["']Geist["']/.test(body));
  expect(geist.flatMap((body) => [...body.matchAll(/src:\s*([^;]+);/g)].map(([, source]) => source))).toEqual(['url("./fonts/geist-latin-wght.woff2") format("woff2")']);
  expect(await Bun.file(path.join(import.meta.dir, "src/effect/fonts/geist-latin-wght.woff2")).exists()).toBe(true);
});
