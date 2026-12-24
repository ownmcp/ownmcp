import { expect, test } from "bun:test";
import { Effect, Logger } from "effect";
import { withoutHome } from "./home-folder.ts";
import type { System } from "./system.ts";

type Case = readonly [string, System, ReadonlyArray<string>, string, string];

const posix = ["/home/dan"];
const windows = [String.raw`C:\Users\Daniel Long`, String.raw`C:\Users\DANIEL~1`];

test.each<Case>([
  ["the folder itself", "linux", posix, "open '/home/dan'", "open '~'"],
  ["a path in it", "darwin", ["/Users/dan"], "in /Users/dan/Library/x.", "in ~/Library/x."],
  ["a switch of a command line", "linux", posix, "--user-data-dir=/home/dan/x", "--user-data-dir=~/x"],
  ["a file address", "linux", posix, "file:///home/dan/x", "file:~/x"],
  ["every path of a line", "linux", posix, "/home/dan/a -> /home/dan/b", "~/a -> ~/b"],
  ["the end of a sentence", "linux", posix, "It is /home/dan.", "It is ~."],
  ["a folder with a slash at its end", "linux", ["/home/dan/"], "/home/dan/x", "~/x"],
  ["the resolved path beside the link", "darwin", ["/Users/dan", "/Volumes/disk/dan"], "/Volumes/disk/dan/x /Users/dan/x", "~/x ~/x"],
  ["the longer of two folders", "linux", ["/data", "/data/dan"], "/data/dan/x", "~/x"],
  ["a space", "linux", ["/home/dan long"], "/home/dan long/x", "~/x"],
  ["signs of a regular expression", "linux", ["/home/d.n+(1)[$]"], "/home/d.n+(1)[$]/x /home/dan+(1)[$]/x", "~/x /home/dan+(1)[$]/x"],
])("%s is replaced", (_, on, folders, line, expected) => {
  expect(withoutHome(on, folders)(line)).toBe(expected);
});

test.each<Case>([
  ["a longer name", "linux", posix, "/home/daniel/x /home/dan-2/x /home/dan_2/x /home/dan.old/x /home/dan@corp/x", ""],
  ["the same names in another folder", "linux", posix, "/mnt/home/dan/x", ""],
  ["other upper and lower case outside Windows", "linux", posix, "/home/Dan/x", ""],
  ["a longer name on Windows", "win32", [String.raw`C:\Users\DAN`], String.raw`C:\Users\DANIEL\x C:\Users\DAN~1\x C:\Users\dan.CORP\x`, ""],
  ["any path, with the root as home folder", "linux", ["/"], "/home/dan/x in /", ""],
  ["any path, with an empty home folder", "linux", [""], "/home/dan/x", ""],
  ["any path, with a relative home folder", "linux", ["dan"], "/home/dan/x dan", ""],
  ["any path, with a drive as home folder", "win32", ["C:\\"], String.raw`C:\Users\dan`, ""],
  ["any path, without a home folder", "linux", [], "/home/dan/x", ""],
])("%s stays as it is", (_, on, folders, line) => {
  expect(withoutHome(on, folders)(line)).toBe(line);
});

test.each([
  ["backslashes", String.raw`C:\Users\Daniel Long\x`, String.raw`~\x`],
  ["slashes", "C:/Users/Daniel Long/x", "~/x"],
  ["the doubled backslashes of JSON", String.raw`C:\\Users\\Daniel Long\\x`, String.raw`~\\x`],
  ["lower case", String.raw`c:\users\daniel long\x`, String.raw`~\x`],
  ["the short form", String.raw`C:\Users\DANIEL~1\AppData`, String.raw`~\AppData`],
  ["the short form in lower case with slashes", "c:/users/daniel~1/x", "~/x"],
])("a Windows path with %s is replaced", (_, line, expected) => {
  expect(withoutHome("win32", windows)(line)).toBe(expected);
});

test("a home folder on a Windows share is replaced", () => {
  expect(withoutHome("win32", [String.raw`\\server\homes\dan`])(String.raw`\\server\homes\dan\x \\server\homes\daniel\x`)).toBe(String.raw`~\x \\server\homes\daniel\x`);
});

test.each([
  ["a double quote", 'd"n', '/home/d"n/x', String.raw`message="open '~/x'"`],
  ["an apostrophe in the quotes of a command line", "d'n l", String.raw`/home/d'\''n l/x`, String.raw`message="open '~/x'"`],
  ["a backslash in the quotes of a command line", String.raw`d\n l`, String.raw`/home/d'\\'n l/x`, String.raw`message="open '~/x'"`],
])("a folder name with %s is replaced in the finished line", async (_, name, written, expected) => {
  const lines: string[] = [];
  const logger = Logger.map(Logger.map(Logger.formatSimple, withoutHome("linux", [`/home/${name}`])), (line) => void lines.push(line));
  await Effect.runPromise(Effect.logError(`open '${written}'`).pipe(Effect.provide(Logger.layer([logger]))));
  expect(lines).toEqual([expect.stringContaining(expected)]);
});
