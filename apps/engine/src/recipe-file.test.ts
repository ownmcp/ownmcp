import { expect, test } from "bun:test";
import path from "node:path";
import { Effect } from "effect";
import { scratch } from "../test/harness.ts";
import { copyNamed } from "../test/recipe-copies.ts";
import { readCopy, writeCopy } from "./recipe-file.ts";

const writtenUntil = async (installation: string, name: string, step: number) => {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "../test/recipe-file-cut.ts"), installation, name, String(step)], { stdout: "ignore", stderr: "pipe" });
  const [stderr, code] = await Promise.all([child.stderr.text(), child.exited]);
  if (code !== 0 && stderr !== "") throw new Error(stderr);
  return code === 0;
};

test("the integrations on the device are the old or the new ones, whole, after a kill at each step of their change", async () => {
  const seen: string[] = [];
  for (let step = 1, whole = false; !whole; step += 1) {
    const installation = scratch(`recipe-file-${step}`);
    await Effect.runPromise(writeCopy(installation, copyNamed("Before")));
    whole = await writtenUntil(installation, "After", step);
    const held = await Effect.runPromise(readCopy(installation));
    const name = held.sites[0]?.name ?? "none";
    expect(held).toEqual(copyNamed(name));
    seen.push(name);
  }
  expect({ first: seen[0], last: seen.at(-1), changes: new Set(seen).size, steps: seen.length > 4 }).toEqual({ first: "Before", last: "After", changes: 2, steps: true });
}, 60_000);
