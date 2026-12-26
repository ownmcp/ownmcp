import { readFileSync } from "node:fs";

export interface Ports {
  readonly origin: number;
  readonly transport: number;
}

const declared: Ports = { origin: 8787, transport: 8788 };

const origin = Number(process.env["OWNMCP_FIXTURE_PORT"] ?? declared.origin);

export const fixedPorts: Ports = { origin, transport: origin + 1 };

export const recipeSource = (name: "recipe" | "open") =>
  readFileSync(new URL(`${name}/recipe.json`, import.meta.url), "utf8")
    .replaceAll(`http://127.0.0.1:${declared.origin}`, `http://127.0.0.1:${fixedPorts.origin}`)
    .replaceAll(`http://127.0.0.1:${declared.transport}`, `http://127.0.0.1:${fixedPorts.transport}`);
