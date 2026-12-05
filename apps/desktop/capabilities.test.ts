import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import path from "node:path";

const commands = ["links", "links_applied", "shown", "phases", "phases_close", "restart", "rpc_open", "rpc_send", "rpc_close"].map((command) => `allow-${command.replaceAll("_", "-")}`);

const allowed = new Set(["core:window:allow-show", "core:window:allow-hide", "core:window:allow-start-dragging", "opener:allow-open-url", ...commands]);

const shell = path.join(import.meta.dir, "src-tauri");

const identifierOf = (permission: unknown) => (typeof permission === "string" ? permission : typeof permission === "object" && permission !== null && "identifier" in permission ? String(permission.identifier) : String(permission));

test("the interface holds no permission beyond show, hide, drag, open a link and its nine commands", async () => {
  const files = readdirSync(path.join(shell, "capabilities")).filter((file) => file.endsWith(".json"));
  const capabilities = await Promise.all(files.map((file) => Bun.file(path.join(shell, "capabilities", file)).json()));
  const granted = capabilities.flatMap((capability: { permissions: unknown[] }) => capability.permissions.map(identifierOf));
  const config = await Bun.file(path.join(shell, "tauri.conf.json")).json();
  expect({ beyond: granted.filter((permission) => !allowed.has(permission)), inline: config.app.security.capabilities ?? [], global: config.app.withGlobalTauri ?? false, files }).toEqual({
    beyond: [],
    inline: [],
    global: false,
    files: ["main.json"],
  });
});
