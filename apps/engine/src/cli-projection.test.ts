import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { childEnvironment, enrolled, entryEngine, fixtureSite, testEngine } from "../test/platform-engine.ts";

const script = path.join(import.meta.dir, "../test/synthetic-cli.ts");

const spawned = async (args: readonly string[], stdin?: string) => {
  const child = Bun.spawn([process.execPath, script, ...args], { stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { exitCode, stdout, stderr };
};

const directories: Array<string> = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const made = () => {
  const directory = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-cli-"));
  directories.push(directory);
  return directory;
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

  test("F4: tool call takes its fields, its tool input and its intent id from flags, and refuses --repeat-of and a journaled write without --intent-id before any call", async () => {
    const input = { conversation: "c-1", text: "hi" };
    const flagged = await run(["tool", "call", "--tool", "send_message", "--account", "a", "--input", "-", "--intent-id", "i-1", "--json"], JSON.stringify(input));
    const repeat = Bun.spawn([process.execPath, ...testEngine, "cli", "tool", "call", "--tool", "send_message", "--repeat-of", "x", "--json"], { env: childEnvironment(made()), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [repeatOut, repeatErr, repeatCode] = await Promise.all([new Response(repeat.stdout).text(), new Response(repeat.stderr).text(), repeat.exited]);
    const journaled = await spawned(["note", "keep", "--text", "hi", "--json"]);
    expect({
      flagged,
      repeat: { exitCode: repeatCode, stdout: repeatOut, refused: repeatErr.includes("Unrecognized flag: --repeat-of") },
      journaled: { exitCode: journaled.exitCode, refused: journaled.stderr.includes("Missing required flag: --intent-id"), called: journaled.stderr.includes("called") },
    }).toEqual({
      flagged: { exitCode: 0, output: { result: { tool: "send_message", account: "a", input, intentId: "i-1" } } },
      repeat: { exitCode: 2, stdout: "", refused: true },
      journaled: { exitCode: 1, refused: true, called: false },
    });
  });

  test("F4: a write tool through tool call without --intent-id is InputInvalid at /intentId and leaves no claim", async () => {
    const site = fixtureSite();
    const engine = await entryEngine(made, [enrolled("a")], site);
    const refused = await engine.cli(["tool", "call", "--tool", "send_message", "--account", "a", "--input", "-"], JSON.stringify({ conversation: "c-1", text: "hi" }));
    await engine.stop();
    expect({ refused, claims: await engine.claims(), requests: site.requests() }).toEqual({
      refused: { exitCode: 1, output: { error: expect.objectContaining({ _tag: "InputInvalid", paths: ["/intentId"], code: "input_invalid" }) } },
      claims: [],
      requests: [],
    });
  });

  test("names the values of a field in the help and in the refusal of another value, before the call", async () => {
    const [help, refused, structured] = await Promise.all([spawned(["clock", "face", "--help"]), spawned(["clock", "face", "--face", "oval"]), run(["clock", "face", "--face", "oval", "--json"])]);
    expect({ help: help.stdout.includes("The shape of the clock. Takes round, square, or none."), refused, structured }).toEqual({
      help: true,
      refused: { exitCode: 1, stdout: "", stderr: "InputInvalid (input_invalid): The input is invalid.\n--face takes round, square, or none.\n" },
      structured: { exitCode: 1, output: { error: expect.objectContaining({ details: [{ origin: "core", text: "--face takes round, square, or none." }], paths: ["/face"] }) } },
    });
  });

  test("prints a text of the site with its control characters escaped", async () => {
    expect((await spawned(["clock", "alarm"])).stderr).toContain('InputInvalid (input_invalid): The input is invalid.\n"\\u001b[2Jcleared"\n');
  });

  test("names a locked keyring and the unlock, and adds nothing for a store that is locked for another reason", async () => {
    const outputs = await Promise.all([spawned(["clock", "wind", "--cause", "keyring"]), spawned(["clock", "wind", "--cause", "file"])]);
    const summary = "called clock wind\nStoreLocked (store_locked): A store this call needs is locked.\n";
    expect(outputs.map(({ exitCode, stderr }) => [exitCode, stderr])).toEqual([
      [1, `${summary}Your device's keychain or keyring is locked, so unlock it first.\n`],
      [1, summary],
    ]);
  });

  test("prints the report of an action for a person, and its result with --json", async () => {
    const outputs = await Promise.all([spawned(["clock", "face", "--face", "round"]), spawned(["clock", "face", "--face", "round", "--json"])]);
    expect(outputs.map(({ exitCode, stdout }) => [exitCode, stdout])).toEqual([
      [0, "The face is round, you asked for round.\n"],
      [0, '{"face":"round"}\n'],
    ]);
  });

  test("describes a group of commands in the help", async () => {
    expect((await spawned(["--help"])).stdout).toContain("Reads and moves the clock.");
  });

  test("prints a typed refusal of the call as the catalog error", async () => {
    expect(await run(["clock", "stop", "--json"])).toEqual({ exitCode: 1, output: { error: { _tag: "SettingRefused", setting: "autostart", code: "setting_refused" } } });
  });
});
