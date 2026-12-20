import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import path from "node:path";

const commands = ["links", "links_applied", "shown", "device_name", "phases", "phases_close", "restart", "rpc_open", "rpc_send", "rpc_close", "update_check", "update_apply"].map((command) => `allow-${command.replaceAll("_", "-")}`);

const granted = ["core:window:allow-start-dragging", ...commands];

const shell = path.join(import.meta.dir, "src-tauri");

const identifierOf = (permission: unknown) => (typeof permission === "string" ? permission : typeof permission === "object" && permission !== null && "identifier" in permission ? String(permission.identifier) : String(permission));

test("the interface holds exactly its twelve commands and the window drag", async () => {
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
