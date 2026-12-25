import { mkdirSync } from "node:fs";
import path from "node:path";
import { plugin } from "bun";

const runtime = path.join(process.env["HOME"] ?? "", "runtime");
mkdirSync(runtime, { recursive: true, mode: 0o700 });

const contents = `
export const loginRuntimePath = () => (${JSON.stringify({ found: true, path: runtime })});
export const tmpfsRefusal = () => undefined;
`;

void plugin({
  name: "own-login",
  setup: (build) => void build.onLoad({ filter: /[/\\]linux[/\\]login\.ts$/ }, () => ({ loader: "ts", contents })),
});

await import("../src/main.ts");
