import path from "node:path";
import { parseArgs } from "node:util";
import { views } from "../e2e/pictures/views.ts";

const usage = `bun run pictures [view...] [--size 1120x720] [--macos] [--out target/pictures]\nViews: ${Object.keys(views).join(", ")}`;

const { values, positionals } = parseArgs({ args: Bun.argv.slice(2), allowPositionals: true, options: { size: { type: "string", default: "1120x720" }, macos: { type: "boolean", default: false }, out: { type: "string", default: "target/pictures" }, help: { type: "boolean", default: false } } });
const size = /^(\d+)x(\d+)$/.exec(values.size);
const unknown = positionals.filter((name) => !Object.hasOwn(views, name));

if (values.help || size === null || unknown.length > 0) {
  console.error(unknown.length > 0 ? `No view has the name ${unknown.join(", ")}.\n${usage}` : usage);
  process.exit(values.help ? 0 : 2);
}

const wanted = { names: positionals.length > 0 ? positionals : Object.keys(views), width: Number(size[1]), height: Number(size[2]), macos: values.macos, out: path.resolve(values.out) };
const run = Bun.spawn(["bun", "run", "playwright", "test", "--config", "e2e/pictures/playwright.config.ts"], { cwd: path.join(import.meta.dir, ".."), env: { ...process.env, PICTURES: JSON.stringify(wanted) }, stdio: ["ignore", "inherit", "inherit"] });
process.exit(await run.exited);
