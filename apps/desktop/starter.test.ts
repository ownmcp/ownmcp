import { expect, test } from "bun:test";
import path from "node:path";
import { type Local, mismatches, type Pinned, readLocal } from "./tools/starter.ts";

const pinned: Pinned = await Bun.file(path.join(import.meta.dir, "starter.json")).json();
const local = await readLocal();

const changedFile = (changed: string): Local => ({ ...local, hash: (file) => (file === changed ? "0".repeat(64) : local.hash(file)) });

test("the desktop matches the tokens, fonts, helpers, packages and component classes of the starter pin", () => {
  expect(mismatches(pinned, local)).toEqual([]);
});

test.each(["src/effect/tokens.css", "src/effect/ui/utils.ts", "src/effect/fonts/geist-latin-wght.woff2"])("a changed %s fails the check", (file) => {
  const starter = pinned.files.find((entry) => entry.path === file)?.starter;
  expect(mismatches(pinned, changedFile(file))).toEqual([`${file} differs from ${starter} at ${pinned.pin.slice(0, 10)}`]);
});

test("a class that a component gains or loses fails the check", () => {
  const inset = local.components["sidebar-inset"] ?? "";
  const changed = { ...local, components: { ...local.components, "sidebar-inset": inset.replace("bg-background", "bg-card") } };
  expect(mismatches(pinned, changed)).toEqual([`sidebar-inset differs from the starter at ${pinned.pin.slice(0, 10)}: +bg-card -bg-background`]);
});

test("a changed package declaration and its resolution fail the check", () => {
  const lock = local.lock.replace('"clsx": ["clsx@2.1.1"', '"clsx": ["clsx@2.1.2"');
  expect(mismatches(pinned, { ...local, declared: { ...local.declared, clsx: "2.1.2" }, lock })).toEqual([
    "clsx is declared as 2.1.2, the starter declares 2.1.1",
    "clsx resolves to 2.1.2, the starter resolves 2.1.1",
  ]);
});
