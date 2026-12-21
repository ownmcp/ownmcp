import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const desktop = import.meta.dir;
const root = path.join(desktop, "..", "..");
const trees: string[] = [];

type Fault = { readonly file: string; readonly lines: readonly string[]; readonly line: number };

const links = (scratch: string) =>
  [
    [path.join(root, "node_modules"), path.join(scratch, "node_modules")],
    [path.join(root, "packages"), path.join(scratch, "packages")],
    [path.join(desktop, "node_modules"), path.join(scratch, "apps", "desktop", "node_modules")],
  ] as const;

const tree = (fault?: Fault) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ownmcp-desktop-check-"));
  trees.push(scratch);
  const copy = path.join(scratch, "apps", "desktop");
  for (const name of ["src", "e2e", "tools"]) fs.cpSync(path.join(desktop, name), path.join(copy, name), { recursive: true });
  for (const entry of fs.readdirSync(desktop, { withFileTypes: true })) {
    if (entry.isFile() && /\.(ts|json)$/.test(entry.name)) fs.copyFileSync(path.join(desktop, entry.name), path.join(copy, entry.name));
  }
  fs.copyFileSync(path.join(root, "tsconfig.json"), path.join(scratch, "tsconfig.json"));
  for (const [target, link] of links(scratch)) fs.symlinkSync(target, link, "junction");
  if (fault) fs.writeFileSync(path.join(copy, fault.file), `${fault.lines.join("\n")}\n`);
  return copy;
};

const check = async (fault?: Fault) => {
  const run = Bun.spawn([process.execPath, "run", "check"], { cwd: tree(fault), stdout: "pipe", stderr: "pipe" });
  const [output, exitCode] = await Promise.all([new Response(run.stdout).text(), run.exited]);
  return { exitCode, output };
};

afterAll(() => {
  for (const scratch of trees) {
    for (const [, link] of links(scratch)) fs.unlinkSync(link);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

const view = 'import type { Html } from "effect/ui/html";';

const faults: ReadonlyArray<readonly [string, Fault]> = [
  ["a wrong prop type", { file: "src/effect/pages/Planted.ts", lines: [view, 'import { Badge } from "../ui/badge.ts";', 'export const planted = (h: Html.H<never>) => Badge(h, { variant: "loud" });'], line: 3 }],
  ["a missing alt", { file: "src/effect/pages/Planted.ts", lines: [view, 'import { Image } from "../ui/image.ts";', 'export const planted = (h: Html.H<never>) => Image(h, { src: "a.png" });'], line: 3 }],
  ["a malformed view", { file: "src/effect/pages/Planted.ts", lines: [view, "export const planted = (h: Html.H<never>) =>", "  h.div.children(h.span;"], line: 3 }],
  ["an adjacent TypeScript mismatch", { file: "src/effect/planted.ts", lines: ['import { usedAgo } from "$lib/used.ts";', "export const planted: number = usedAgo(undefined, new Date());"], line: 2 }],
  ["a missing component import", { file: "src/effect/pages/Planted.ts", lines: [view, 'export const planted = (h: Html.H<never>) => Badge(h, { variant: "outline" });'], line: 2 }],
  [
    "a call of the owner's tool call",
    {
      file: "src/effect/planted.ts",
      lines: ['import { Effect } from "effect";', 'import { engine } from "$lib/shell.ts";', 'export const planted = Effect.flatMap(engine, (client) => client["tool call"]({ tool: "whoami", input: {} }));'],
      line: 3,
    },
  ],
];

describe("the desktop type check", () => {
  test("passes the tree with no diagnostic", async () => {
    expect(await check()).toEqual({ exitCode: 0, output: "" });
  });

  test.each(faults)("fails %s and names its file and line", async (_, fault) => {
    const { exitCode, output } = await check(fault);
    expect(exitCode).toBe(1);
    expect(output).toContain(`${fault.file}(${fault.line},`);
  });
});
