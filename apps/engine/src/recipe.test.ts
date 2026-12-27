import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { scratch } from "../test/harness.ts";
import { childEnvironment, testEngine } from "../test/platform-engine.ts";

const fixture = path.join(import.meta.dir, "../../../fixtures/site/recipe");

type Node = { [name: string]: unknown };

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

const recipeDirectory = async (edit: (files: Map<string, string>) => void = () => {}) => {
  const directory = await mkdtemp(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-recipe-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const files = new Map(await Promise.all(["recipe.json", "cases.json", "icon.svg"].map(async (name) => [name, await readFile(path.join(fixture, name), "utf8")] as const)));
  edit(files);
  await Promise.all([...files].map(([name, text]) => writeFile(path.join(directory, name), text)));
  return directory;
};

const engine = async (args: readonly string[]) => {
  const child = Bun.spawn([process.execPath, ...testEngine, "cli", "recipe", ...args], { env: childEnvironment(scratch("recipe-home")), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  return { stdout, stderr, exitCode };
};

const swapped = (files: Map<string, string>) => {
  const document = JSON.parse(files.get("cases.json") ?? "{}") as { cases: Array<{ id: string; exchanges: Array<Node> }> };
  const [pat, lee] = ["pat", "lee"].map((id) => document.cases.find((replayCase) => replayCase.id === id)?.exchanges[1]);
  if (pat === undefined || lee === undefined) throw new Error("the fixture lacks the cases pat and lee");
  [pat.reply, lee.reply] = [lee.reply, pat.reply];
  files.set("cases.json", JSON.stringify(document));
};

type Cases = { cases: Array<{ tool: string; id: string; expect: Node; exchanges: Array<Node> }> };
type Recipe = { operations: { transportWrite: Node }; tools: Node };

const edited = (change: (cases: Cases, recipe: Recipe) => void) => (files: Map<string, string>) => {
  const [cases, recipe] = [JSON.parse(files.get("cases.json") ?? "{}") as Cases, JSON.parse(files.get("recipe.json") ?? "{}") as Recipe];
  change(cases, recipe);
  files.set("cases.json", JSON.stringify(cases));
  files.set("recipe.json", JSON.stringify(recipe));
};

const withoutRepeat = edited(({ cases }) => cases.forEach(({ exchanges }) => exchanges.forEach((exchange) => delete exchange.repeat)));

const withoutCondition = "a write declares the condition that tells its result apart from a refusal";

describe("ownmcp-engine cli recipe", () => {
  test("validate accepts the fixture directory and prints one JSON line", async () => {
    const seen = await engine(["validate", await recipeDirectory(), "--json"]);
    expect({ exitCode: seen.exitCode, output: JSON.parse(seen.stdout), stderr: seen.stderr }).toEqual({ exitCode: 0, output: { recipe: "fixture-site", tools: 10, cases: 44 }, stderr: "" });
  });

  test("validate refuses a missing and an extra file with exit code 1 and names each file", async () => {
    const directory = await recipeDirectory((files) => {
      files.delete("icon.svg");
      files.set("notes.txt", "");
    });
    const machine = await engine(["validate", directory, "--json"]);
    const refusals = (JSON.parse(machine.stdout) as { error: { _tag: string; refusals: Array<{ file: string }> } }).error;
    expect({ exitCode: machine.exitCode, tag: refusals._tag, files: refusals.refusals.map(({ file }) => file) }).toEqual({ exitCode: 1, tag: "RecipeRefused", files: ["notes.txt", "icon.svg"] });
    const plain = await engine(["validate", directory]);
    expect({ exitCode: plain.exitCode, stdout: plain.stdout, lines: plain.stderr.trim().split("\n").map((line) => line.split(":")[0]) }).toEqual({ exitCode: 1, stdout: "", lines: ["notes.txt", "icon.svg"] });
  });

  test("validate refuses a file above its limit and a symbolic link to a regular file, each once, and accepts a link to the directory itself", async () => {
    const directory = await recipeDirectory();
    const elsewhere = await recipeDirectory();
    const link = path.join(elsewhere, "recipe");
    await symlink(directory, link, process.platform === "win32" ? "junction" : "dir");
    expect((await engine(["validate", link])).exitCode).toBe(0);
    await truncate(path.join(directory, "cases.json"), 4_000_001);
    await rm(path.join(directory, "icon.svg"));
    await symlink(path.join(elsewhere, "icon.svg"), path.join(directory, "icon.svg"), "file");
    const seen = await engine(["validate", directory]);
    expect({ exitCode: seen.exitCode, stdout: seen.stdout, lines: seen.stderr.trim().split("\n") }).toEqual({
      exitCode: 1,
      stdout: "",
      lines: ["cases.json: the file has 4000001 bytes, above the limit of 4000000 bytes", "icon.svg: a recipe directory holds this name as a regular file"],
    });
  });

  test("validate refuses a write without a condition by its place, as text and as JSON, also beside a refused logo", async () => {
    const unconditioned = (files: Map<string, string>) => {
      const document = JSON.parse(files.get("recipe.json") ?? "{}") as { operations: { sendMessage: Node } };
      delete document.operations.sendMessage.condition;
      files.set("recipe.json", JSON.stringify(document));
    };
    const directory = await recipeDirectory(unconditioned);
    const twice = await recipeDirectory((files) => {
      unconditioned(files);
      files.set("icon.svg", "<svg/>");
    });
    const [plain, machine, both] = await Promise.all([engine(["validate", directory]), engine(["validate", directory, "--json"]), engine(["validate", twice])]);
    const { error } = JSON.parse(machine.stdout) as { error: { _tag: string; refusals: Array<{ file: string; pointer: string }> } };
    const placesOf = (stderr: string) => [...new Set(stderr.split("\n").flatMap((line) => /^(?:icon\.svg|recipe\.json)[^:]*/u.exec(line) ?? []))];
    expect({ codes: [plain.exitCode, machine.exitCode], line: plain.stderr.trim().split("\n")[0], tag: error._tag, places: error.refusals.map(({ file, pointer }) => [file, pointer]), both: placesOf(both.stderr) }).toEqual({
      codes: [1, 1],
      line: `recipe.json /operations/sendMessage/condition: ${withoutCondition}`,
      tag: "RecipeRefused",
      places: [["recipe.json", "/operations/sendMessage/condition"]],
      both: ["icon.svg", "recipe.json /operations/sendMessage/condition"],
    });
  });

  test("validate names the field of an unsupported format version", async () => {
    const directory = await recipeDirectory((files) => files.set("recipe.json", JSON.stringify({ ...(JSON.parse(files.get("recipe.json") ?? "{}") as Node), version: 2 })));
    const seen = await engine(["validate", directory]);
    expect({ exitCode: seen.exitCode, field: seen.stderr.startsWith("recipe.json /version: ") }).toEqual({ exitCode: 1, field: true });
  });

  test("test passes every fixture case", async () => {
    const seen = await engine(["test", await recipeDirectory(), "--json"]);
    const report = JSON.parse(seen.stdout) as { passed: number; failed: number; cases: Array<{ passed: boolean; attempts: number; claims: number }> };
    expect({ exitCode: seen.exitCode, passed: report.passed, failed: report.failed, cases: report.cases.length }).toEqual({ exitCode: 0, passed: 44, failed: 0, cases: 44 });
    expect(report.cases.filter(({ passed, attempts, claims }) => !passed || attempts !== claims)).toEqual([]);
  });

  test("test keeps weak pages, a send echo and one finished thread from certifying an account list", async () => {
    const seen = await engine(["test", await recipeDirectory(), "--json"]);
    const report = JSON.parse(seen.stdout) as { cases?: Array<{ tool: string; id: string; passed: boolean }>; error?: { cases: Array<{ tool: string; id: string; passed: boolean }> } };
    const cases = report.cases ?? report.error?.cases ?? [];
    const weak = ["list_conversations/moved-entity", "list_conversations/deleted-entity", "list_conversations/end-only", "send_message/committed", "list_messages/thread-complete"];
    expect(weak.map((name) => ({ case: name, passed: cases.find(({ tool, id }) => `${tool}/${id}` === name)?.passed }))).toEqual(weak.map((name) => ({ case: name, passed: true })));
  });

  test("test bounds an observed value of a failed case in its JSON report", async () => {
    const long = "x".repeat(2048);
    const directory = await recipeDirectory((files) => {
      const document = JSON.parse(files.get("cases.json") ?? "{}") as { cases: Array<{ id: string; exchanges: Array<{ reply: { json: Node } }> }> };
      const reply = document.cases.find(({ id }) => id === "signed-in")?.exchanges[0]?.reply;
      if (reply === undefined) throw new Error("the fixture lacks the case signed-in");
      reply.json = { account: { id: long } };
      files.set("cases.json", JSON.stringify(document));
    });
    const seen = await engine(["test", directory, "--json"]);
    const { error } = JSON.parse(seen.stdout) as { error: { cases: Array<{ id: string; attempts: number; claims: number; failures: Array<{ kind: string; observed: string }> }> } };
    const failedCase = error.cases.find(({ id }) => id === "signed-in");
    expect({ exitCode: seen.exitCode, attempts: failedCase?.attempts, claims: failedCase?.claims, kinds: failedCase?.failures.map(({ kind }) => kind), bounded: failedCase?.failures.every(({ observed }) => observed.length <= 512), whole: seen.stdout.includes(long) }).toEqual({
      exitCode: 1,
      attempts: 1,
      claims: 1,
      kinds: ["outcome"],
      bounded: true,
      whole: false,
    });
  });

  test("test fails two cases with swapped replies by their case ids and exit code 1", async () => {
    const directory = await recipeDirectory(swapped);
    const machine = await engine(["test", directory, "--json"]);
    const { error } = JSON.parse(machine.stdout) as { error: { _tag: string; failed: number; cases: Array<{ tool: string; id: string; passed: boolean }> } };
    expect({ exitCode: machine.exitCode, tag: error._tag, failed: error.cases.filter(({ passed }) => !passed).map(({ tool, id }) => `${tool}/${id}`) }).toEqual({
      exitCode: 1,
      tag: "CasesFailed",
      failed: ["read_conversation/pat", "read_conversation/lee"],
    });
    const plain = await engine(["test", directory]);
    expect({ exitCode: plain.exitCode, failed: plain.stderr.split("\n").filter((line) => line.startsWith("fail ")), summary: plain.stdout.trim().split("\n").at(-1) }).toEqual({
      exitCode: 1,
      failed: ["fail read_conversation/pat", "fail read_conversation/lee"],
      summary: "42 passed, 2 failed",
    });
  });

  test("test refuses a directory without cases.json", async () => {
    const seen = await engine(["test", await recipeDirectory((files) => files.delete("cases.json"))]);
    expect({ exitCode: seen.exitCode, stdout: seen.stdout, file: seen.stderr.startsWith("cases.json: ") }).toEqual({ exitCode: 1, stdout: "", file: true });
  });

  test("test refuses a recipe without the recorded reply to a repeated write and names each operation, while validate and diff accept it", async () => {
    const bare = await recipeDirectory(withoutRepeat);
    const machine = await engine(["test", bare, "--json"]);
    const { error } = JSON.parse(machine.stdout) as { error: { _tag: string; refusals: Array<{ file: string; reason: string }> } };
    expect({ exitCode: machine.exitCode, tag: error._tag, files: error.refusals.map(({ file }) => file), named: ["sendMessage", "transportWrite"].map((id, index) => error.refusals[index]?.reason.includes(id)) }).toEqual({
      exitCode: 1,
      tag: "RecipeRefused",
      files: ["cases.json", "cases.json"],
      named: [true, true],
    });
    const diff = await engine(["diff", bare, await recipeDirectory(), "--json"]);
    expect({ validate: (await engine(["validate", bare])).exitCode, diff: diff.exitCode, output: JSON.parse(diff.stdout) }).toEqual({ validate: 0, diff: 0, output: { level: "none", changes: [], notes: [], structure: [], values: [] } });
  });

  test("test names the status of a repeat that the recipe rejects or the site stores as a second message, and prints no header and no body of it", async () => {
    const shown = async (repeat: { readonly status: number; readonly json: Node }) => {
      const directory = await recipeDirectory(
        edited(({ cases }) => {
          const exchange = cases.find(({ tool, id }) => tool === "send_message" && id === "committed")?.exchanges[2];
          if (exchange === undefined) throw new Error("the fixture lacks the case committed");
          exchange.repeat = { ...repeat, headers: { "set-cookie": "session=header-7" } };
        }),
      );
      const outputs = [await engine(["test", directory]), await engine(["test", directory, "--json"])].map(({ exitCode, stdout, stderr }) => ({ exitCode, text: stdout + stderr }));
      return outputs.map(({ exitCode, text }) => ({ exitCode, shown: ["send_message", "sendMessage", `status ${repeat.status}`, "accepts only once", "header-7", "body-7"].filter((part) => text.includes(part)) }));
    };
    const rejected = await shown({ status: 409, json: { error: "token", applied: false, token: "t-1", note: "body-7" } });
    const stored = await shown({ status: 201, json: { account: "a", conversationId: "c-1", messageId: "body-7", token: "t-1" } });
    expect({ rejected, stored }).toEqual({
      rejected: ["plain", "json"].map(() => ({ exitCode: 1, shown: ["send_message", "sendMessage", "status 409"] })),
      stored: ["plain", "json"].map(() => ({ exitCode: 1, shown: ["send_message", "sendMessage", "status 201", "accepts only once"] })),
    });
  });

  test("test passes a write without outcomes whose case holds the repeated reply, and asks for none for a write that no tool uses", async () => {
    const unsettled = edited(({ cases }, { operations }) => {
      delete operations.transportWrite.outcomes;
      cases.filter(({ tool }) => tool === "send_transport").forEach((replayCase) => (replayCase.expect = { error: "OutcomeUnknown", write: "maybe_committed" }));
    });
    const unused = edited((file, { tools }) => {
      delete tools.send_transport;
      file.cases = file.cases.filter(({ tool }) => tool !== "send_transport");
    });
    const seen = [await engine(["test", await recipeDirectory(unsettled)]), await engine(["test", await recipeDirectory(unused)])];
    expect(seen.map(({ exitCode, stdout, stderr }) => ({ exitCode, summary: stdout.trim().split("\n").at(-1), stderr }))).toEqual([
      { exitCode: 0, summary: "44 passed, 0 failed", stderr: "" },
      { exitCode: 0, summary: "43 passed, 0 failed", stderr: "" },
    ]);
  });

  test("diff names a major for an optional input made required, with its path and witness", async () => {
    const released = await recipeDirectory();
    const candidate = await recipeDirectory((files) => {
      const document = JSON.parse(files.get("recipe.json") ?? "{}") as { operations: { session: Node } };
      document.operations.session.input = { type: "object", properties: { verbose: { type: "boolean" } }, required: ["verbose"] };
      files.set("recipe.json", JSON.stringify(document));
    });
    const machine = await engine(["diff", released, candidate, "--json"]);
    const output = JSON.parse(machine.stdout) as { level: string; changes: Array<{ level: string; direction: string; path: string; witness?: unknown }>; structure: Array<{ op: string; path: string }> };
    const tool = output.changes.filter(({ path }) => path.startsWith("/tools/whoami"));
    expect({
      exitCode: machine.exitCode,
      level: output.level,
      input: tool.filter(({ direction }) => direction === "input").map(({ level, path, witness }) => ({ level, path, witness })),
      callers: tool.filter(({ direction }) => direction === "caller").map(({ witness }) => witness),
      structure: output.structure.map(({ op, path }) => `${op} ${path}`),
    }).toEqual({
      exitCode: 0,
      level: "major",
      input: [
        { level: "major", path: "/tools/whoami/input/required", witness: {} },
        { level: "minor", path: "/tools/whoami/input/properties/verbose", witness: { verbose: true } },
      ],
      callers: ["signed-in", "signed-out", "redirected", "different-subject", "unbound"],
      structure: ["add /operations/session/input/properties", "add /operations/session/input/required"],
    });
    const plain = await engine(["diff", released, candidate]);
    const lines = plain.stdout.trim().split("\n").map((line) => line.split(":")[0]?.trim());
    expect({ exitCode: plain.exitCode, first: lines[0], input: lines.filter((line) => line?.startsWith("major input /tools/")) }).toEqual({
      exitCode: 0,
      first: "major",
      input: ["major input /tools/whoami/input/required"],
    });
  });

  test("diff prints each changed value of the recipe and its logo, old and new, whole and with its invisible characters", async () => {
    type Document = { name: string; auth: Node; limits: Node; operations: Record<string, Node>; tools: Record<string, Node>; entities: Record<string, Node>; views: Record<string, Node> };
    const long = "x".repeat(70_000);
    const site = (change: (document: Document) => void, logo: string) =>
      recipeDirectory((files) => {
        const document = JSON.parse(files.get("recipe.json") ?? "{}") as Document;
        const { session, findConversation } = document.operations;
        if (session === undefined || findConversation === undefined) throw new Error("the fixture lacks an operation");
        document.operations.status = structuredClone(session);
        session.request = { query: [{ name: "view", value: "full" }], headers: { "x-client": "1" } };
        Object.assign(findConversation.request as Node, { body: { kind: "json", value: { with: "{with}", scope: "inbox", "to\u2066": [], short: [], wide: [] } } });
        change(document);
        files.set("recipe.json", JSON.stringify(document));
        files.set("icon.svg", `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">\n${logo}\n</svg>`);
      });
    const released = await site(() => {}, '<path d="M4 4h16"/>');
    const candidate = await site((document) => {
      const { operations, tools, entities, views } = document;
      document.name = "Fixture page";
      document.auth.probe = "status";
      document.limits.accountPerDay = 2500;
      Object.assign(operations.session ?? {}, { request: { query: [{ name: "view", value: "all" }], headers: { "x-client": "2" } } });
      Object.assign(operations.findConversation?.request as Node, { body: { kind: "json", value: { with: "{with}", scope: "archive", "to\u2066": [null, {}, "a\nb", "c\nd"], short: ["y".repeat(96)], wide: ["y".repeat(97)] } } });
      Object.assign(operations.getConversation ?? {}, { method: "DELETE" });
      Object.assign(operations.status ?? {}, { input: { type: "object", properties: { "at\u202e": { type: "string" } } } });
      delete operations.getConversation?.cache;
      Object.assign(operations.sendMessage ?? {}, { path: "/api/conversations/{conversation}/drafts", invalidates: [{ entity: "conversation", key: "conversation" }] });
      Object.assign(tools.whoami ?? {}, { description: "Prüft\u200b das \"Konto\"\u202e \\u{200b}\t\u00a0\u3164." });
      tools.who = { description: "Returns the account.", task: { kind: "single", operation: "status" } };
      Object.assign(entities.conversation ?? {}, { label: long });
      Object.assign(views.conversation ?? {}, { html: "<p>\n  {{ title }} \n\\u{200b}\u200b</p>\n" });
    }, '<path d="M4 4h12"/>');
    const plain = await engine(["diff", released, candidate]);
    const lines = plain.stdout.trimEnd().split("\n");
    expect({ exitCode: plain.exitCode, stderr: plain.stderr, raw: plain.stdout.match(/(?![ \n])[\p{C}\p{Z}]/gu), first: lines[0], groups: lines.slice(1).filter((line) => !line.startsWith(" ")), values: lines.slice(1, lines.indexOf("changes")) }).toEqual({
      exitCode: 0,
      stderr: "",
      raw: null,
      first: "major: 5 changes, 19 changed values",
      groups: ["requests and sign-in", "limits", "tools", "entities", "views", "logo", "everything else", "changes", "notes"],
      values: [
        "requests and sign-in",
        "  /operations/session/request/query/0/value",
        '    - "full"',
        '    + "all"',
        "  /operations/session/request/headers/x-client",
        '    - "1"',
        '    + "2"',
        "  /operations/getConversation/method",
        '    - "GET"',
        '    + "DELETE"',
        "  /operations/getConversation/cache",
        '    - {"maxAge": 60}',
        "  /operations/findConversation/request/body/value/scope",
        '    - "inbox"',
        '    + "archive"',
        String.raw`  /operations/findConversation/request/body/value/to\u{2066}`,
        "    - []",
        "    + [",
        "    +   null,",
        "    +   {},",
        "    +   | a",
        "    +   | b",
        "    +   ,",
        "    +   | c",
        "    +   | d",
        "    + ]",
        "  /operations/findConversation/request/body/value/short",
        "    - []",
        `    + ["${"y".repeat(96)}"]`,
        "  /operations/findConversation/request/body/value/wide",
        "    - []",
        "    + [",
        `    +   "${"y".repeat(97)}"`,
        "    + ]",
        "  /operations/sendMessage/path",
        '    - "/api/conversations/{conversation}/messages"',
        '    + "/api/conversations/{conversation}/drafts"',
        "  /operations/sendMessage/invalidates",
        '    - [{"entity": "conversation", "key": "conversation"}, {"entity": "message", "key": "conversation"}]',
        '    + [{"entity": "conversation", "key": "conversation"}]',
        "  /operations/status/input/properties",
        String.raw`    + {"at\u{202e}": {"type": "string"}}`,
        "  /tools/who",
        '    + {"description": "Returns the account.", "task": {"kind": "single", "operation": "status"}}',
        "  /auth/probe",
        '    - "session"',
        '    + "status"',
        "limits",
        "  /limits/accountPerDay",
        "    - 2000",
        "    + 2500",
        "tools",
        "  /tools/whoami/description",
        '    - "Returns the signed-in account of the fixture site."',
        '    + "Prüft\\u{200b} das \\"Konto\\"\\u{202e} \\\\u{200b}\\u{9}\\u{a0}\\u{3164}."',
        "entities",
        "  /entities/conversation/label",
        `    + "${long}"`,
        "views",
        "  /views/conversation/html",
        '    - "<p>{{ title }}</p>"',
        "    + | <p>",
        String.raw`    + |   {{ title }}\u{20}`,
        String.raw`    + | \u{5c}u{200b}\u{200b}</p>`,
        "    + | ",
        "logo",
        "  /logo",
        '    - | <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">',
        '    - | <path d="M4 4h16"/>',
        "    - | </svg>",
        '    + | <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">',
        '    + | <path d="M4 4h12"/>',
        "    + | </svg>",
        "everything else",
        "  /name",
        '    - "Fixture site"',
        '    + "Fixture page"',
      ],
    });
  });

  test("diff prints an object of a request and the aliases of a tool whole when a member is added or moves, and no other object", async () => {
    type Operations = Record<string, Node>;
    const site = (tuple: Node, fields: Node, value: Node, projection: Node, request: Node, aliases: Node) =>
      recipeDirectory((files) => {
        const document = JSON.parse(files.get("recipe.json") ?? "{}") as { operations: Operations; tools: Operations };
        const { session, findConversation, composeToken } = document.operations;
        if (session === undefined || findConversation === undefined || composeToken === undefined) throw new Error("the fixture lacks an operation");
        Object.assign(document.tools.post_message ?? {}, { aliases });
        document.operations.postForm = { ...structuredClone(findConversation), request: { ...(findConversation.request as Node), body: { kind: "form", fields } } };
        Object.assign(composeToken.request as Node, { query: [{ name: "variables", tuple }] });
        Object.assign(findConversation.request as Node, { body: { kind: "json", value: { with: "{with}", filter: value } } });
        Object.assign(session, { request, projection, output: { schema: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } }, required: ["id"] } } });
        files.set("recipe.json", JSON.stringify(document));
      });
    const [tuple, fields, value, projection, request] = [{ conversation: "{conversation}", count: "20" }, { with: "{with}", scope: "inbox" }, { from: 1, to: 2 }, { id: "#/account/id", name: "#/account/name" }, { headers: { "x-a": "1", "x-b": "2" } }];
    const released = await site(tuple, fields, value, projection, request, { thread: "conversation", chat: "conversation" });
    const moved = await site({ count: "20", conversation: "{conversation}" }, { scope: "inbox", with: "{with}" }, { to: 2, from: 1 }, { name: "#/account/name", id: "#/account/id" }, request, { chat: "conversation", thread: "conversation" });
    const added = await site({ conversation: "{conversation}", start: "0", count: "20" }, fields, { from: 1 }, projection, { headers: { "x-a": "1", "x-c": "3", "x-b": "2" }, query: [{ name: "view", value: "all" }] }, { thread: "conversation", chat: "conversation" });
    const seen = await Promise.all([moved, added].map((directory) => engine(["diff", released, directory])));
    expect(seen.map(({ stdout }) => stdout.split("\nchanges\n")[0]?.trimEnd().split("\n").slice(1))).toEqual([
      [
        "requests and sign-in",
        "  /operations/findConversation/request/body/value/filter",
        '    - {"from": 1, "to": 2}',
        '    + {"to": 2, "from": 1}',
        "  /operations/composeToken/request/query/0/tuple",
        '    - {"conversation": "{conversation}", "count": "20"}',
        '    + {"count": "20", "conversation": "{conversation}"}',
        "  /operations/postForm/request/body/fields",
        '    - {"with": "{with}", "scope": "inbox"}',
        '    + {"scope": "inbox", "with": "{with}"}',
        "  /tools/post_message/aliases",
        '    - {"thread": "conversation", "chat": "conversation"}',
        '    + {"chat": "conversation", "thread": "conversation"}',
      ],
      [
        "requests and sign-in",
        "  /operations/session/request/headers",
        '    - {"x-a": "1", "x-b": "2"}',
        '    + {"x-a": "1", "x-c": "3", "x-b": "2"}',
        "  /operations/session/request/query",
        '    + [{"name": "view", "value": "all"}]',
        "  /operations/findConversation/request/body/value/filter",
        '    - {"from": 1, "to": 2}',
        '    + {"from": 1}',
        "  /operations/composeToken/request/query/0/tuple",
        '    - {"conversation": "{conversation}", "count": "20"}',
        '    + {"conversation": "{conversation}", "start": "0", "count": "20"}',
      ],
    ]);
  });

  test("diff prints the changes of a result apart from the requests, and a new operation with the requests", async () => {
    const released = await recipeDirectory();
    const results = ({ operations: { session, getConversation } }: { operations: Record<string, Node> }) => {
      Object.assign(session ?? {}, { projection: { id: "#/account/key" } });
      Object.assign((getConversation?.output as { schema: Node }).schema, { title: "Conversation" });
      delete getConversation?.rows;
    };
    const directoryOf = (change: (document: { operations: Record<string, Node> }) => void) =>
      recipeDirectory((files) => {
        const document = JSON.parse(files.get("recipe.json") ?? "{}") as { operations: Record<string, Node> };
        change(document);
        files.set("recipe.json", JSON.stringify(document));
      });
    const mixed = await directoryOf((document) => {
      results(document);
      Object.assign(document.operations.sendMessage ?? {}, { path: "/api/conversations/{conversation}/drafts" });
      document.operations.status = { ...document.operations.session, path: "/status" };
      Object.assign((document as { limits?: Node }).limits ?? {}, { accountPerDay: 2500 });
    });
    const seen = await Promise.all([mixed, await directoryOf(results)].map((directory) => engine(["diff", released, directory])));
    const shown = seen.map(({ stdout }) => stdout.split("\nchanges\n")[0]?.split("\n").slice(1).filter((line) => !line.startsWith("    ")));
    const answers = ["results", "  /operations/session/projection/id", "  /operations/getConversation/output/schema/title", "  /operations/getConversation/rows"];
    expect(shown).toEqual([["requests and sign-in", "  /operations/sendMessage/path", "  /operations/status", ...answers, "limits", "  /limits/accountPerDay"], answers]);
  });

  test("diff prints the results that a later request can use, and what decides the call of a tool, with the requests", async () => {
    type Document = { operations: Record<string, Node>; tools: Record<string, Node>; entities: Record<string, Node> };
    const released = await recipeDirectory();
    const shownOf = async (change: (document: Document) => void) => {
      const candidate = await recipeDirectory((files) => {
        const document = JSON.parse(files.get("recipe.json") ?? "{}") as Document;
        change(document);
        files.set("recipe.json", JSON.stringify(document));
        files.delete("cases.json");
      });
      const { stdout } = await engine(["diff", released, candidate]);
      return stdout.split("\nchanges\n")[0]?.split("\n").slice(1).filter((line) => !line.startsWith("    "));
    };
    const seen = await Promise.all([
      shownOf(({ operations: { session, getConversation, findConversation, readConversation, composeToken }, entities: { conversation } }) => {
        Object.assign(conversation?.schema as Node, { required: ["id", "title"] });
        Object.assign(conversation ?? {}, { key: "title" });
        Object.assign(getConversation ?? {}, { cache: { maxAge: 0 } });
        Object.assign(session ?? {}, { projection: { id: "#/account" } });
        Object.assign(findConversation ?? {}, { projection: { id: "#/account" } });
        Object.assign(readConversation ?? {}, { projection: "#/thread" });
        Object.assign(composeToken ?? {}, { projection: { token: "#/account" } });
      }),
      shownOf(({ operations: { findConversation }, tools: { read_conversation } }) => {
        Object.assign(findConversation ?? {}, { projection: { id: "#/account" } });
        Object.assign(read_conversation ?? {}, { description: "Reads a conversation.", task: { kind: "single", operation: "getConversation" } });
      }),
      shownOf(({ operations: { session }, tools }) => {
        Object.assign(session ?? {}, { projection: { id: "#/account" } });
        tools.read_again = { description: "Reads a conversation again.", task: { kind: "lookupThenRead", lookup: "session", read: "readConversation" } };
        delete tools.read_receipt;
        Object.assign(tools.whoami ?? {}, { task: { kind: "single", operation: "transportSession" } });
      }),
    ]);
    expect(seen).toEqual([
      [
        "requests and sign-in",
        "  /operations/getConversation/cache/maxAge",
        "  /operations/findConversation/projection/id",
        "  /operations/composeToken/projection/token",
        "  /entities/conversation/key",
        "results",
        "  /operations/session/projection/id",
        "  /operations/readConversation/projection",
        "entities",
        "  /entities/conversation/schema/required",
      ],
      [
        "requests and sign-in",
        "  /operations/findConversation/projection/id",
        "  /tools/read_conversation/task/kind",
        "  /tools/read_conversation/task/lookup",
        "  /tools/read_conversation/task/read",
        "  /tools/read_conversation/task/operation",
        "tools",
        "  /tools/read_conversation/description",
      ],
      ["requests and sign-in", "  /operations/session/projection/id", "  /tools/whoami/task/operation", "  /tools/read_receipt", "  /tools/read_again"],
    ]);
  });

  test("diff prints a changed logo alone and gives the values as JSON", async () => {
    const [start, drawing] = ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">', '<path d="M4 4h16v16H4z"/></svg>'];
    const icon = `${start}\n${drawing}\n`;
    const released = await recipeDirectory((files) => files.set("icon.svg", icon));
    const candidate = await recipeDirectory((files) => files.set("icon.svg", `\ufeff${icon.trimEnd()}`));
    const plain = await engine(["diff", released, candidate]);
    const machine = await engine(["diff", released, candidate, "--json"]);
    expect({ plain: plain.stdout.trimEnd().split("\n"), machine: JSON.parse(machine.stdout) }).toEqual({
      plain: ["none: 0 changes, 1 changed values", "logo", "  /logo", `    - | ${start}`, `    - | ${drawing}`, "    - | ", `    + | \\u{feff}${start}`, `    + | ${drawing}`],
      machine: { level: "none", changes: [], notes: [], structure: [], values: [{ pointer: "/logo", before: icon, after: `\ufeff${icon.trimEnd()}` }] },
    });
  });

  test("diff compares a directory whose array bound is 2^32 items with itself and exits 0", async () => {
    const huge = await recipeDirectory((files) => {
      const document = JSON.parse(files.get("recipe.json") ?? "{}") as { operations: { listConversations: { output: { schema: Node } } } };
      document.operations.listConversations.output.schema.minItems = 4294967296;
      files.set("recipe.json", JSON.stringify(document));
    });
    const seen = await engine(["diff", huge, huge, "--json"]);
    expect({ exitCode: seen.exitCode, output: JSON.parse(seen.stdout) }).toEqual({ exitCode: 0, output: { level: "none", changes: [], notes: [], structure: [], values: [] } });
  });

  test("diff reports no change for the same directory and refuses an invalid candidate with exit code 1", async () => {
    const released = await recipeDirectory();
    const same = await engine(["diff", released, released, "--json"]);
    expect({ exitCode: same.exitCode, output: JSON.parse(same.stdout) }).toEqual({ exitCode: 0, output: { level: "none", changes: [], notes: [], structure: [], values: [] } });
    const broken = await engine(["diff", released, await recipeDirectory((files) => files.delete("icon.svg"))]);
    expect({ exitCode: broken.exitCode, stdout: broken.stdout, file: broken.stderr.startsWith("icon.svg: ") }).toEqual({ exitCode: 1, stdout: "", file: true });
  });

  const canonical = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    if (typeof value !== "object" || value === null) return JSON.stringify(value);
    return `{${Object.entries(value)
      .toSorted(([left], [right]) => (left < right ? -1 : 1))
      .map(([name, item]) => `${JSON.stringify(name)}:${canonical(item)}`)
      .join(",")}}`;
  };
  const sha256 = (value: unknown) => new Bun.CryptoHasher("sha256").update(canonical(value)).digest("hex");

  const evidenceBeside = async (directory: string, reviewBy: string, change: (entries: Array<Node>) => void = () => {}) => {
    const { cases } = JSON.parse(await readFile(path.join(directory, "cases.json"), "utf8")) as { cases: Array<{ tool: string; id: string; expect: Node; then?: Array<{ expect: Node }> }> };
    const entries = cases.map((replayCase): Node => ({
      id: `ev-${replayCase.tool}-${replayCase.id}`,
      suite: "cases.json",
      case: `${replayCase.tool}/${replayCase.id}`,
      caseSha256: sha256(replayCase),
      expectation: { basis: "the behaviour of the fixture site", sha256: sha256([replayCase.expect, ...(replayCase.then ?? []).map(({ expect }) => expect)]) },
      integrationRevision: "1",
      transformationRevision: "none",
      maintainer: "ownmcp",
      source: { class: "publication", reference: "fixtures/site" },
      assertions: [{ provider: "fixture", surface: "HTTP", sourceRevision: "1", field: "the recorded reply", readAt: "2026-12-01T00:00:00Z", reviewBy }],
    }));
    change(entries);
    const folder = await mkdtemp(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-evidence-"));
    cleanups.push(() => rm(folder, { recursive: true, force: true }));
    const file = path.join(folder, "evidence.json");
    await writeFile(file, JSON.stringify({ format: "ownmcp.evidence", version: 1, entries }));
    return file;
  };

  test("evidence reports a past review and a case without an entry, and fails for them with --require-current alone", async () => {
    const directory = await recipeDirectory();
    const past = await evidenceBeside(directory, "2026-12-02T00:00:00Z");
    const partial = await evidenceBeside(directory, "2999-01-01T00:00:00Z", (entries) => void entries.shift());
    const complete = await evidenceBeside(directory, "2999-01-01T00:00:00Z");
    const seen = await Promise.all([past, partial, complete].flatMap((file) => [[], ["--require-current"]].map((flags) => engine(["evidence", directory, "--entries", file, ...flags]))));
    const expired = "0 current, 44 expired, 0 failed, 0 cases without an entry";
    const uncovered = "43 current, 0 expired, 0 failed, 1 cases without an entry";
    const current = "44 current, 0 expired, 0 failed, 0 cases without an entry";
    expect(seen.map(({ exitCode, stdout }) => [exitCode, stdout.trim().split("\n").at(-1)])).toEqual([
      [0, expired],
      [1, expired],
      [0, uncovered],
      [1, uncovered],
      [0, current],
      [0, current],
    ]);
  });

  test("evidence fails an entry whose case has changed, names the new digest, and refuses a file that it cannot read as entries", async () => {
    const released = await recipeDirectory();
    const file = await evidenceBeside(released, "2999-01-01T00:00:00Z");
    const changed = await recipeDirectory(edited(({ cases }) => cases.filter(({ id }) => id === "signed-in").forEach(({ exchanges }) => exchanges.forEach(({ reply }) => Object.assign(reply as Node, { headers: { "x-served-by": "b" } })))));
    const machine = await engine(["evidence", changed, "--entries", file, "--json"]);
    const { error } = JSON.parse(machine.stdout) as { error: { _tag: string; failed: number; entries: Array<{ case: string; state: string; reasons: Array<string> }> } };
    const { cases } = JSON.parse(await readFile(path.join(changed, "cases.json"), "utf8")) as { cases: Array<{ id: string }> };
    const missing = await engine(["evidence", released, "--entries", path.join(released, "none.json"), "--json"]);
    expect({
      exitCode: machine.exitCode,
      tag: error._tag,
      failed: error.entries.filter(({ state }) => state === "failed").map(({ case: name, reasons }) => [name, reasons]),
      missing: [missing.exitCode, (JSON.parse(missing.stdout) as { error: { _tag: string } }).error._tag],
    }).toEqual({
      exitCode: 1,
      tag: "ClaimsFailed",
      failed: [["whoami/signed-in", [`the case has the SHA-256 ${sha256(cases.find(({ id }) => id === "signed-in"))}`]]],
      missing: [1, "RecipeRefused"],
    });
  });

  test("evidence accepts a linked file of 4,000,000 bytes and refuses a larger one by its size", async () => {
    const directory = await recipeDirectory();
    const file = await evidenceBeside(directory, "2999-01-01T00:00:00Z");
    const link = path.join(path.dirname(file), "link.json");
    await symlink(file, link, "file");
    const text = await readFile(file, "utf8");
    await writeFile(file, text.padEnd(4_000_000));
    const atLimit = await engine(["evidence", directory, "--entries", link]);
    await writeFile(file, text.padEnd(4_000_001));
    const above = await engine(["evidence", directory, "--entries", link]);
    expect([atLimit, above].map(({ exitCode, stderr }) => ({ exitCode, stderr: stderr.trim() }))).toEqual([
      { exitCode: 0, stderr: "" },
      { exitCode: 1, stderr: `${link}: the file has 4000001 bytes, above the limit of 4000000 bytes` },
    ]);
  });

  test("leaves exit code 2 for a command without its directory", async () => {
    expect((await engine(["validate"])).exitCode).toBe(2);
  });
});
