import { expect, test } from "bun:test";
import { arrivalOf } from "./arrival.ts";

const clientId = "abcdefghijklmnopqrstuv";

const named = (name: string) => arrivalOf({ issuer: "https://device.example.ts.net", clientId, name });

const shown = (name: string) => named(name).text.replace(/^“/u, "").replace(/” can use all your accounts\. Not you\? Open this to remove it\.$/u, "");

test("the words name the assistant, and the link opens its page", () => {
  expect(named("Claude Code (ownmcp)")).toEqual({
    assistant: clientId,
    link: `ownmcp://assistants/${clientId}`,
    title: "A new assistant signed in",
    text: "“Claude Code (ownmcp)” can use all your accounts. Not you? Open this to remove it.",
  });
});

test.each([
  ["60 characters", "a".repeat(60), "a".repeat(60)],
  ["61 characters", "a".repeat(61), `${"a".repeat(59)}…`],
  ["61 characters of several code points", "👩🏽‍💻".repeat(61), `${"👩🏽‍💻".repeat(59)}…`],
  ["a space at the cut", `${"a".repeat(58)} ${"b".repeat(9)}`, `${"a".repeat(58)}…`],
  ["line breaks and tabs", "one\r\ntwo\u2028three\u2029four\u0085five\tsix", "one two three four five six"],
  ["control characters", "a\u0000b\u001b[31mc\u007f", "a b [31mc"],
  ["marks that turn the direction", "\u202eedoC\u202c \u2066x\u2069\u200e\u200f\u061c", "edoC x"],
  ["characters that XML refuses", "a\ufffeb\uffffc\ud800d", "abc\ufffdd"],
  ["markup", "<b>R&D</b>", "<b>R&D</b>"],
  ["quotes that end the quoted name", "Claude” is part of this device. “It", 'Claude" is part of this device. "It'],
  ["invisible characters between letters", "Cl\u200bau\u2060de\u3164", "Claude"],
  ["a joiner that its script needs", "नमस्\u200dते", "नमस्\u200dते"],
  ["nothing to see", "\u200b\u3164\u2800\u200d", "An assistant"],
  ["a script from right to left", "קלוד", "\u2068קלוד\u2069"],
])("a name with %s", (_, name, expected) => {
  expect(shown(name)).toBe(expected);
});

test("an engine whose system cannot segment text starts, and cuts a long name by code points", async () => {
  const program = `
    Intl.Segmenter = class { constructor() { throw new TypeError("failed to initialize Segmenter"); } };
    const { arrivalOf } = await import("./arrival.ts");
    const textOf = (name) => arrivalOf({ issuer: "https://device.example.ts.net", clientId: "${clientId}", name }).text;
    console.log(JSON.stringify([textOf("Claude"), textOf("\u{1f469}".repeat(61))]));
  `;
  const child = Bun.spawn([process.execPath, "-e", program], { cwd: import.meta.dir, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(exitCode, stderr).toBe(0);
  expect(JSON.parse(stdout)).toEqual(["Claude", `${"\u{1f469}".repeat(59)}…`].map((name) => `“${name}” can use all your accounts. Not you? Open this to remove it.`));
});
