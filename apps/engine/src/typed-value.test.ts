import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { removeOnceReleased } from "../../../packages/browser/test/removal.ts";
import { endsInput, inTerminal, type Keys } from "../test/terminal.ts";

const source = path.join(import.meta.dir, "..", "test", "typed-value-child.ts");

let program = "";

beforeAll(async () => {
  program = path.join(mkdtempSync(path.join(tmpdir(), "ownmcp-typed-value-")), process.platform === "win32" ? "child.exe" : "child");
  const built = Bun.spawn([process.execPath, "build", "--compile", source, "--outfile", program], { stdout: "ignore", stderr: "pipe" });
  if ((await built.exited) !== 0) throw new Error(await new Response(built.stderr).text());
}, 120_000);

const typedIn = async (args: ReadonlyArray<string>, keys: Keys) => {
  const { screen } = await inTerminal([program, "typed", ...args], keys);
  const [answer] = /<\{.*\}>/u.exec(screen) ?? [];
  return { screen: screen.replace(answer ?? "", ""), answer: answer === undefined ? undefined : JSON.parse(answer.slice(1, -1)) };
};

describe("a value typed at a terminal", () => {
  test("a secret one leaves no character on the screen", async () => {
    const { screen, answer } = await typedIn(["now", "*PIN"], [["PIN:", "c4nary\u00e4x\u007f\r"]]);
    expect({ answer, leaked: screen.includes("c4nary") }).toEqual({ answer: { typing: true, seen: ["c4nary\u00e4"] }, leaked: false });
  });

  test("a visible one and a secret one come in their order", async () => {
    const { screen, answer } = await typedIn(["now", "Address", "*Password"], [["Address:", "ann@example.org\r"], ["Password:", "c4nary\r"]]);
    expect({ answer, shown: screen.includes("ann@example.org"), leaked: screen.includes("c4nary") }).toEqual({ answer: { typing: true, seen: ["ann@example.org", "c4nary"] }, shown: true, leaked: false });
  });

  test.each(["\r", "\r\n"])("a secret one that is pasted with a visible one stays off the screen, with %j between them", async (ends) => {
    const { screen, answer } = await typedIn(["now", "Address", "*Password"], [["Address:", `ann@example.org${ends}c4nary${ends}`]]);
    expect({ answer, shown: screen.includes("ann@example.org"), leaked: screen.includes("c4nary") }).toEqual({ answer: { typing: true, seen: ["ann@example.org", "c4nary"] }, shown: true, leaked: false });
  });

  test.skipIf(process.platform === "win32")("a visible one is drawn as it is corrected", async () => {
    const { screen } = await typedIn(["now", "Name"], [["Name:", "x"], ["x", "\u0015Ad\u8a9e"], ["\u8a9e", "\u007fe\u0301"], ["e\u0301", "\u007f\r"]]);
    const cells: string[] = [];
    let at = 0;
    for (const character of screen.split("\n")[0] ?? "") {
      if (character === "\b") at -= 1;
      else if (Bun.stringWidth(character) === 0) cells[at - 1] += character;
      else for (const cell of [character, ""].slice(0, Bun.stringWidth(character))) cells[at++] = cell;
    }
    expect(cells.join("").trim()).toBe("Name: Ade");
  });

  test.skipIf(process.platform === "win32")("a visible one comes on a system that cannot segment text", async () => {
    const child = `
      Intl.Segmenter = class { constructor() { throw new TypeError("failed to initialize Segmenter"); } };
      process.argv = ["bun", "child", "typed", "now", "Name"];
      await import(${JSON.stringify(source)});
    `;
    const { screen } = await inTerminal([process.execPath, "-e", child], [["Name:", "Ad\u8a9ex\u007f\r"]]);
    expect(screen).toContain('<{"typing":true,"seen":["Ad\u8a9e"]}>');
  });

  test.each([
    ["Escape before it", [["PIN:", "\u001b"], ["", "1234\r"]], "1234"],
    ["Escape after it", [["PIN:", "1234\u001b\r"]], "1234"],
    ["an arrow key", [["PIN:", "12\u001b[D34\u001bOC\r"]], "1234"],
    ["F1 on the console of Linux", [["PIN:", "12\u001b[[A34\r"]], "1234"],
    ["a letter with Alt", [["PIN:", "12\u001bx34\r"]], "1234"],
    ["Enter inside a sequence", [["PIN:", "1234\u001b[1\r"]], "1234"],
    ["Ctrl-D after it", [["PIN:", "12\u000434\r"]], "1234"],
    ["Ctrl-U", [["PIN:", "99\u00151234\r"]], "1234"],
  ] satisfies ReadonlyArray<readonly [string, Keys, string]>)("keeps its characters with %s", async (_, keys, seen) => {
    expect((await typedIn(["now", "*PIN"], [...keys])).answer).toEqual({ typing: true, seen: [seen] });
  });

  test("comes after standard input has ended once", async () => {
    const { screen, answer } = await typedIn(["after-input", "*PIN"], [["", `{}${endsInput}`], ["PIN:", "c4nary\r"]]);
    expect({ answer, leaked: screen.includes("c4nary") }).toEqual({ answer: { typing: true, seen: ["c4nary"] }, leaked: false });
  }, 60_000);

  test("the name of a field steers no terminal", async () => {
    const { screen, answer } = await typedIn(["now", "PIN\r\u001b]0;gone\u0007\u202e"], [["u202e:", "c4nary\r"]]);
    expect({ answer, shown: screen.includes("PIN\\u000d\\u001b]0;gone\\u0007\\u202e:") }).toEqual({ answer: { typing: true, seen: ["c4nary"] }, shown: true });
  });

  test.each(["c4n\u0003", "c4n\u001b[1\u0003"])("Ctrl-C ends the wait after %j", async (keys) => {
    const { answer } = await typedIn(["now", "*PIN"], [["PIN:", keys]]);
    expect(answer).toEqual({ typing: true, seen: "interrupted" });
  });
});

describe("a value from a pipe", () => {
  test("is given up after 64 KiB while the writer goes on", async () => {
    const child = Bun.spawn([program, "whole", "now"], { stdin: "pipe", stdout: "pipe" });
    void child.stdin.write("1".repeat(90_000));
    void child.stdin.flush();
    const said = await new Response(child.stdout).text();
    expect(said).toContain("Unreadable");
  });

  const piped = async (way: string, bytes: string) => {
    const child = Bun.spawn([program, way, "now"], { stdin: new TextEncoder().encode(bytes), stdout: "pipe" });
    return JSON.parse((await new Response(child.stdout).text()).trim().slice(1, -1));
  };

  test.each([
    ["line", "Ada\nBob\n", ["Ada"]],
    ["line", "Ada\r\n", ["Ada"]],
    ["line", "", "None"],
    ["whole", "c4nary\n", ["c4nary"]],
    ["whole", "c4nary\r\n", ["c4nary"]],
    ["whole", "c4n\nary", ["c4n\nary"]],
    ["whole", "\n", "None"],
  ])("%s of %j", async (way, bytes, seen) => {
    expect(await piped(way, bytes)).toEqual({ typing: false, seen });
  });
});

afterAll(() => removeOnceReleased(path.dirname(program)));
