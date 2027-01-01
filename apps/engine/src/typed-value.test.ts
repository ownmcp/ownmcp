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

  test("comes after standard input has ended once", async () => {
    const { screen, answer } = await typedIn(["after-input", "*PIN"], [["", `{}${endsInput}`], ["PIN:", "c4nary\r"]]);
    expect({ answer, leaked: screen.includes("c4nary") }).toEqual({ answer: { typing: true, seen: ["c4nary"] }, leaked: false });
  }, 60_000);

  test("the name of a field steers no terminal", async () => {
    const { screen, answer } = await typedIn(["now", "PIN\r\u001b]0;gone\u0007\u202e"], [["u202e:", "c4nary\r"]]);
    expect({ answer, shown: screen.includes("PIN\\u000d\\u001b]0;gone\\u0007\\u202e:") }).toEqual({ answer: { typing: true, seen: ["c4nary"] }, shown: true });
  });

  test("Ctrl-C ends the wait", async () => {
    const { answer } = await typedIn(["now", "*PIN"], [["PIN:", "c4n\u0003"]]);
    expect(answer).toEqual({ typing: true, seen: "interrupted" });
  });
});

describe("a value from a pipe", () => {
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
