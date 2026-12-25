import fs from "node:fs";
import { alias } from "@ownmcp/actions/clients";

type Fields = { readonly [name: string]: unknown };

const fieldsOf = (value: unknown): Fields => (typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value)) : {});

const listOf = (value: unknown): readonly string[] => (Array.isArray(value) ? value.map(String) : []);

export const launchIn = (text: string): readonly string[] => {
  const tables = fieldsOf(text.trimStart().startsWith("{") ? JSON.parse(text) : Bun.TOML.parse(text));
  const { command, args } = fieldsOf(fieldsOf(tables["mcpServers"] ?? tables["mcp_servers"])[alias]);
  return typeof command === "string" ? [command, ...listOf(args)] : [];
};

export const givenBy = (stdout: string): { readonly launch: readonly string[]; readonly add: readonly string[]; readonly entry: string } => {
  const { destination, step } = fieldsOf(JSON.parse(stdout));
  const { entry, command } = fieldsOf(step);
  const text = typeof entry === "string" ? entry : fs.readFileSync(String(destination), "utf8");
  return { launch: launchIn(text), add: listOf(command), entry: text };
};
