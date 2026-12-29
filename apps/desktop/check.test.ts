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

const tree = (faults: readonly Fault[]) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ownmcp-desktop-check-"));
  trees.push(scratch);
  const copy = path.join(scratch, "apps", "desktop");
  for (const name of [path.join("src", "lib"), path.join("src", "effect", "ui")]) fs.cpSync(path.join(desktop, name), path.join(copy, name), { recursive: true });
  for (const name of ["package.json", "tsconfig.json"]) fs.copyFileSync(path.join(desktop, name), path.join(copy, name));
  fs.copyFileSync(path.join(root, "tsconfig.json"), path.join(scratch, "tsconfig.json"));
  for (const [target, link] of links(scratch)) fs.symlinkSync(target, link, "junction");
  for (const { file, lines } of faults) {
    fs.mkdirSync(path.dirname(path.join(copy, file)), { recursive: true });
    fs.writeFileSync(path.join(copy, file), `${lines.join("\n")}\n`);
  }
  return copy;
};

const check = async (faults: readonly Fault[]) => {
  const run = Bun.spawn([process.execPath, "run", "check"], { cwd: tree(faults), stdout: "pipe", stderr: "pipe" });
  const [output, exitCode] = await Promise.all([new Response(run.stdout).text(), run.exited]);
  return { exitCode, errors: Array.from(output.matchAll(/^(\S.*)\((\d+),\d+\): error /gm), ([, file, line]) => `${file}:${line}`) };
};

const place = ({ file, line }: Fault) => `${file}:${line}`;

afterAll(() => {
  for (const scratch of trees) {
    for (const [, link] of links(scratch)) fs.unlinkSync(link);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

const view = 'import type { Html } from "effect/ui/html";';

const typeFaults: ReadonlyArray<readonly [string, Fault]> = [
  ["a wrong prop type", { file: "src/effect/pages/WrongProp.ts", lines: [view, 'import { Badge } from "../ui/badge.ts";', 'export const planted = (h: Html.H<never>) => Badge(h, { variant: "loud" });'], line: 3 }],
  ["a missing alt", { file: "src/effect/pages/MissingAlt.ts", lines: [view, 'import { Image } from "../ui/image.ts";', 'export const planted = (h: Html.H<never>) => Image(h, { src: "a.png" });'], line: 3 }],
  ["an adjacent TypeScript mismatch", { file: "src/effect/mismatch.ts", lines: ['import { usedAgo } from "$lib/used.ts";', "export const planted: number = usedAgo(undefined, new Date());"], line: 2 }],
  ["a missing component import", { file: "src/effect/pages/MissingImport.ts", lines: [view, 'export const planted = (h: Html.H<never>) => Badge(h, { variant: "outline" });'], line: 2 }],
  [
    "a call of the owner's tool call",
    {
      file: "src/effect/tool-call.ts",
      lines: ['import { Effect } from "effect";', 'import { engine } from "$lib/shell.ts";', 'export const planted = Effect.flatMap(engine, (client) => client["tool call"]({ tool: "whoami", input: {} }));'],
      line: 3,
    },
  ],
];

const malformed: Fault = { file: "src/effect/pages/Malformed.ts", lines: [view, "export const planted = (h: Html.H<never>) =>", "  h.div.children(h.span;"], line: 3 };

let typed: ReturnType<typeof check> | undefined;
const checkTypes = () => (typed ??= check(typeFaults.map(([, fault]) => fault)));

describe("the desktop type check", () => {
  test.each(typeFaults)("fails %s and names its file and line", async (_, fault) => {
    const { exitCode, errors } = await checkTypes();
    expect(exitCode).toBe(1);
    expect(errors).toContain(place(fault));
  });

  test("names no file without a fault", async () => {
    const { errors } = await checkTypes();
    expect(errors.toSorted()).toEqual(typeFaults.map(([, fault]) => place(fault)).toSorted());
  });

  test("fails a malformed view and names its file and line", async () => {
    expect(await check([malformed])).toEqual({ exitCode: 1, errors: [place(malformed)] });
  });
});
