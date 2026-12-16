import { describe, expect, test } from "bun:test";
import path from "node:path";

const script = path.join(import.meta.dir, "../test/synthetic-cli.ts");

const spawned = async (args: readonly string[], stdin?: string) => {
  const child = Bun.spawn([process.execPath, script, ...args], { stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
  const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { exitCode, stdout };
};

const run = async (args: readonly string[], stdin?: string) => {
  const { exitCode, stdout } = await spawned(args, stdin);
  return { exitCode, output: stdout.trim() === "" ? undefined : JSON.parse(stdout) };
};

describe("the command line projected from declarations", () => {
  test("decodes a transformed field from its encoded text and prints the encoded result", async () => {
    expect(await run(["clock", "shift", "--at", "2026-12-05T10:00:00.000Z", "--json"])).toEqual({ exitCode: 0, output: { at: "2026-12-05T11:00:00.000Z" } });
  });

  test("passes an optional flag only when it is given, an empty string and a leading zero included, and prints the encoded result", async () => {
    const outputs = await Promise.all([
      run(["clock", "shift", "--at", "2026-12-05T10:00:00.000Z", "--note", "", "--json"]),
      run(["clock", "shift", "--at", "2026-12-05T10:00:00.000Z", "--note", "007", "--json"]),
      run(["app", "records", "count", "--json"]),
      run(["app", "records", "count", "--limit", "007", "--json"]),
    ]);
    expect(outputs).toEqual([
      { exitCode: 0, output: { at: "2026-12-05T11:00:00.000Z", note: "" } },
      { exitCode: 0, output: { at: "2026-12-05T11:00:00.000Z", note: "007" } },
      { exitCode: 0, output: {} },
      { exitCode: 0, output: { limit: "7" } },
    ]);
  });

  test("hands an intent id to a journaled write unchanged beside field flags and beside --input, refuses an empty one, and a local write takes no intent id", async () => {
    const intentId = "Ab-1_z";
    const outputs = await Promise.all([
      run(["note", "keep", "--text", "hi", "--intent-id", intentId, "--json"]),
      run(["note", "keep", "--input", "-", "--intent-id", intentId, "--json"], JSON.stringify({ text: "hi" })),
      run(["note", "keep", "--text", "hi", "--intent-id", "", "--json"]),
    ]);
    const local = await spawned(["clock", "shift", "--at", "2026-12-05T10:00:00.000Z", "--intent-id", intentId, "--json"]);
    expect(outputs.map(({ exitCode, output }) => ({ exitCode, output: output?.error?._tag ?? output }))).toEqual([
      { exitCode: 0, output: { text: "hi", intentId } },
      { exitCode: 0, output: { text: "hi", intentId } },
      { exitCode: 1, output: "InputInvalid" },
    ]);
    expect({ refused: local.exitCode !== 0, offered: local.stdout.includes("--intent-id") }).toEqual({ refused: true, offered: false });
  });

  test("offers the fields of each form of a request union as flags, and refuses flags of both forms before the call", async () => {
    const outputs = await Promise.all([
      run(["attempt", "echo", "--tool", "site_message_send", "--account", "a1", "--intentId", "k1", "--json"]),
      run(["attempt", "echo", "--attemptId", "h1", "--json"]),
      run(["attempt", "echo", "--attemptId", "h1", "--tool", "site_message_send", "--json"]),
    ]);
    expect(outputs.map(({ exitCode, output }) => ({ exitCode, output: output?.error?._tag ?? output }))).toEqual([
      { exitCode: 0, output: { tool: "site_message_send", account: "a1", intentId: "k1" } },
      { exitCode: 0, output: { attemptId: "h1" } },
      { exitCode: 1, output: "InputInvalid" },
    ]);
  });

  test("reaches a three-word command path and takes its nested, open input from standard input", async () => {
    const input = { filter: { kinds: ["a", "b"] }, labels: { team: "x", any: "y" } };
    expect(await run(["app", "records", "export", "--input", "-", "--json"], JSON.stringify(input))).toEqual({ exitCode: 0, output: input });
  });

  test("refuses an encoded value outside the schema and a closed object with an extra member before the call", async () => {
    const outputs = await Promise.all([
      run(["clock", "shift", "--at", "tomorrow", "--json"]),
      run(["app", "records", "export", "--input", "-", "--json"], JSON.stringify({ filter: { kinds: [], extra: 1 }, labels: {} })),
    ]);
    expect(outputs.map(({ exitCode, output }) => [exitCode, output.error._tag])).toEqual([
      [1, "InputInvalid"],
      [1, "InputInvalid"],
    ]);
  });

  test("quotes a file name as call input and names standard input in the engine's diagnostic", async () => {
    const missing = "/nonexistent/ownmcp-input.json";
    const outputs = await Promise.all([run(["app", "records", "export", "--input", "-", "--json"], "{"), run(["app", "records", "export", "--input", missing, "--json"])]);
    expect(outputs.map(({ exitCode, output }) => [exitCode, output.error.details])).toEqual([
      [1, [{ origin: "core", text: "Standard input holds no JSON." }]],
      [
        1,
        [
          { origin: "core", text: "The file cannot be read." },
          { origin: "caller", text: missing },
        ],
      ],
    ]);
  });

  test("prints a result outside the output schema as OutcomeUnknown and no result", async () => {
    expect(await run(["clock", "drift", "--json"])).toEqual({ exitCode: 1, output: { error: { _tag: "OutcomeUnknown", code: "outcome_unknown" } } });
  });

  test("prints a typed refusal of the call as the catalog error", async () => {
    expect(await run(["clock", "stop", "--json"])).toEqual({ exitCode: 1, output: { error: { _tag: "SettingRefused", setting: "autostart", code: "setting_refused" } } });
  });
});
