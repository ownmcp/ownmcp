import fs from "node:fs";
import path from "node:path";
import { alias } from "@ownmcp.dev/actions/clients";
import { system } from "../src/system.ts";

type Fields = { readonly [name: string]: unknown };

const fieldsOf = (value: unknown): Fields => (typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value)) : {});

const listOf = (value: unknown): readonly string[] => (Array.isArray(value) ? value.map(String) : []);

const launchOf = (server: unknown): readonly string[] => {
  const { command, args } = fieldsOf(server);
  return typeof command === "string" ? [command, ...listOf(args)] : [];
};

export const launchIn = (text: string): readonly string[] => {
  const tables = fieldsOf(text.trimStart().startsWith("{") ? JSON.parse(text) : Bun.TOML.parse(text));
  return launchOf(fieldsOf(tables["mcpServers"] ?? tables["mcp_servers"])[alias]);
};

const readBy = system === "linux" ? ["unzip", "-p"] : [system === "win32" ? path.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "tar.exe") : "tar", "-xOf"];

export const memberIn = (file: string, name: string) => {
  const { exitCode, stdout, stderr } = Bun.spawnSync([...readBy, file, name]);
  if (exitCode !== 0) throw new Error(`The file does not open: ${stderr.toString()}`);
  return stdout;
};

export const manifestIn = (file: string) => memberIn(file, "manifest.json").toString();

const launchInManifest = (text: string) => launchOf(fieldsOf(fieldsOf(JSON.parse(text))["server"])["mcp_config"]);

export const givenBy = (stdout: string): { readonly launch: readonly string[]; readonly add: readonly string[]; readonly entry: string } => {
  const { destination, step } = fieldsOf(JSON.parse(stdout));
  const { entry, command } = fieldsOf(step);
  const file = String(destination);
  const bundled = typeof entry !== "string" && file.endsWith(".mcpb");
  const text = typeof entry === "string" ? entry : bundled ? manifestIn(file) : fs.readFileSync(file, "utf8");
  return { launch: bundled ? launchInManifest(text) : launchIn(text), add: listOf(command), entry: text };
};
