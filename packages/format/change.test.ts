import { describe, expect, test } from "bun:test";
import { Effect, Result } from "effect";
import { type ReplayCase, validateCases } from "./cases.ts";
import { takesLanguage } from "./change.ts";
import { runCase } from "./replay.ts";
import { summarizeTool } from "./summary.ts";
import { caseOf, type Edit, people, refusedAt } from "./test/people.ts";
import { toolSchemasOf } from "./tool-schema.ts";

const site = "https://people.example";
type Input = { readonly [name: string]: string | number | boolean | ReadonlyArray<string> | { readonly [name: string]: string } };
type Expect = ReplayCase["expect"];

const verdictOf = (replayCase: ReplayCase, ...edits: ReadonlyArray<Edit>) => Effect.runPromise(runCase(people(...edits), replayCase));
const failuresOf = async (...given: Parameters<typeof verdictOf>) => (await verdictOf(...given)).failures;
const get = (path: string, json: NonNullable<Extract<NonNullable<Extract<ReplayCase["exchanges"][number], { readonly request: unknown }>["reply"]>, { readonly json: unknown }>["json"]>) => ({ request: { method: "GET" as const, url: `${site}${path}` }, reply: { status: 200, json } });
const post = (path: string, value: { readonly [name: string]: string } | undefined, reply?: { readonly status: number; readonly json?: { readonly [name: string]: string | boolean | ReadonlyArray<{ readonly [name: string]: string | boolean }> } }) => ({
  request: { method: "POST" as const, url: `${site}${path}`, ...(value === undefined ? {} : { body: { kind: "json" as const, value } }) },
  ...(reply === undefined ? {} : { reply }),
});
const sends = (tool: string, input: Input, expected: Expect, exchanges: ReplayCase["exchanges"], rest: Partial<ReplayCase> = {}) => failuresOf(caseOf(tool, input, expected, exchanges, { unique: { token: "t-1" }, ...rest }));
const done = (result: { readonly [name: string]: string }, more: { readonly undo?: string } = {}): Expect => ({ result: { state: "done", result, ...more }, write: "committed" });
const invalid: Expect = { error: "InputInvalid", write: "not_sent" };
const mismatch: Expect = { error: "RecipientMismatch", write: "not_sent" };

const send = ["operations", "send"] as const;
const messageTask = ["tools", "send_message", "task"] as const;
const replyLive = ["tools", "reply", "task", "live"] as const;
const apply = ["presses", "apply"] as const;
const archive = ["presses", "archive"] as const;
const readForm = ["presses", "readForm"] as const;
const text = { type: "string" };
const refusal = { status: 422, outcome: "refused" };

describe("a change that sends a request", () => {
  test.each<readonly [string, string, ReadonlyArray<Edit>]>([
    ["a refused outcome with an unclear status", "/operations/dismiss/outcomes/1/status", [[["operations", "dismiss", "outcomes", 1, "status"], [403, 429]]]],
    ["a refused status of a message", "/tools/send_message/task/write", [[[...send, "outcomes", 1], refusal]]],
    ["a refused status of an invitation", "/tools/invite/task/write", [[["operations", "invite", "outcomes", 1], refusal]]],
    ["an empty reply with a comparison", "/operations/accept/outcomes/0/empty", [[["operations", "accept", "outcomes", 0, "equal"], { "#/id": { from: "input", field: "person" } }]]],
    ["an empty reply whose result has a required field", "/operations/accept/outcomes/0/empty", [[["operations", "accept", "output", "schema"], { type: "object", properties: { id: text }, required: ["id"] }], [["operations", "accept", "projection"], { id: "#/id" }]]],
    ["an empty reply that is refused", "/operations/accept/outcomes/0/empty", [[["operations", "accept", "outcomes", 0], { status: 404, empty: true, outcome: "refused" }]]],
    ["no committed outcome", "/tools/send_message/task/write", [[[...send, "outcomes"], [{ status: 403, outcome: "unknown" }]]]],
    ["an element of a list without a comparison", "/operations/dismiss/outcomes/0/among", [[["operations", "dismiss", "outcomes", 0, "equal"], undefined]]],
    ["a comparison with a unique slot that it lacks", "/operations/reply/outcomes/0/equal/#~1token/slot", [[["operations", "reply", "outcomes", 0, "equal", "#/token", "slot"], "text"]]],
    ["a unique value in a read", "/operations/relation/request/slots/person", [[["operations", "relation", "request", "slots", "person"], { from: "unique", as: "uuid" }]]],
    ["a repeatable read", "/operations/me/repeatable", [[["operations", "me", "repeatable"], true]]],
    ["a second class that limits lacks", "/operations/invite/furtherClasses/0", [[["operations", "invite", "furtherClasses"], ["monthly"]]]],
    ["joined parts for a field that is no text", "/operations/conversation/projection/group", [[["operations", "conversation", "projection", "group"], { join: ["#/group"] }]]],
  ])("is refused for %s", (_, pointer, edits) => {
    expect(refusedAt(...edits)).toContain(pointer);
  });

  test("with a token of the site takes no refused status as proof", () => {
    const token = { kind: "tokenThenWrite", live: "relation", token: "relation", write: "send" };
    expect(refusedAt([["tools", "send_message", "task"], token], [[...send, "repeatable"], true], [[...send, "outcomes", 1], refusal])).toContain("/tools/send_message/task/write");
  });
});

describe("the live read before a change", () => {
  test.each<readonly [string, string, ReadonlyArray<Edit>]>([
    ["a field that it does not return", "/tools/send_message/task/live/targets/0/compare/1/field", [[[...messageTask, "live", "targets", 0, "compare", 1, "field"], "title"]]],
    ["an input that the tool lacks", "/tools/send_message/task/live/targets/0/compare/1/input", [[[...messageTask, "live", "targets", 0, "compare", 1, "input"], "title"]]],
    ["a target without an input", "/tools/send_message/task/live/targets/0/compare", [[[...messageTask, "live", "targets", 0, "compare"], [{ field: "relation", equal: "CONNECTED" }]]]],
    ["a message without its recipient", "/tools/send_message/task/live/targets/0/to", [[[...messageTask, "live", "targets", 0, "to"], undefined]]],
    ["a recipient without a message", "/tools/invite/task/live/targets/0/to", [[["tools", "invite", "task", "live", "targets", 0, "to"], "member"]]],
    ["a list without the row", "/tools/accept/task/live/row", [[["tools", "accept", "task", "live", "row"], undefined]]],
    ["a cached read", "/tools/send_message/task/live/operation", [[["operations", "relation", "cache"], { maxAge: 60 }]]],
    ["everybody without the id", "/tools/reply/task/live/others/id", [[[...replyLive, "others", "id"], "member"]]],
    ["everybody without the name", "/tools/reply/task/live/others/name", [[[...replyLive, "others", "name"], "title"]]],
    ["a message without a live read", "/tools/send_message/task/live", [[[...messageTask, "live"], undefined]]],
    ["a message without a unique value", "/tools/send_message/task/message", [[[...send, "request", "slots", "token"], { from: "input", field: "name" }]]],
    ["a repeatable message", "/tools/send_message/task/message", [[[...send, "repeatable"], true]]],
    ["a message that no tool shows", "/tools/send_message/task/message/read", [[[...messageTask, "message", "read"], "none"]]],
    ["a message that a changing tool shows", "/tools/send_message/task/message/read", [[[...messageTask, "message", "read"], "invite"]]],
    ["a message to the input in place of the live recipient", "/tools/send_message/task/live/targets/0/to", [[[...send, "request", "slots", "member"], { from: "input", field: "person" }]]],
    ["a message to a recipient other than the one it names", "/tools/send_message/task/live/targets/0/to", [[[...messageTask, "live", "targets", 0, "to"], "id"]]],
    ["a recipient that the live read may leave out", "/tools/send_message/task/live/targets/0/to", [[["operations", "relation", "output", "schema", "required"], ["id", "name"]]]],
    ["a recipient that is no text", "/tools/send_message/task/live/targets/0/to", [[["operations", "relation", "output", "schema", "properties", "member"], { type: "integer" }]]],
    ["a reply to the conversation of the input", "/tools/reply/task/live/targets/0/to", [[["operations", "reply", "request", "slots", "conversation"], { from: "input", field: "conversation" }]]],
    ["a second message with another name for its unique value", "/tools/reply/task/message", [[["operations", "reply", "request", "slots", "fresh"], { from: "unique", as: "uuid" }], [["operations", "reply", "request", "slots", "token"], undefined], [["operations", "reply", "request", "body", "value", "token"], "{fresh}"], [["operations", "reply", "outcomes", 0, "equal", "#/token", "slot"], "fresh"]]],
    ["a message in a field that is not sent", "/tools/send_message/task/message/text", [[[...messageTask, "message", "text"], "name"]]],
  ])("is refused for %s", (_, pointer, edits) => {
    expect(refusedAt(...edits)).toContain(pointer);
  });
});

describe("a message to a person", () => {
  const pat = get("/api/people/pat", { id: "pat", member: "m-7", name: "Pat  Ray" });
  const sent = post("/api/messages", { to: "m-7", text: "Hello", token: "t-1" }, { status: 201, json: { id: "x-1", to: "m-7" } });

  test("goes to the member id of the live read, with trimmed text and a name in any letter case", async () => {
    for (const given of ["Pat Ray", " pat ray "]) expect(await sends("send_message", { person: "pat", name: given, text: " Hello\n" }, done({ id: "x-1" }, { undo: "Delete it within 60 minutes." }), [pat, sent])).toEqual([]);
  });

  test("is not sent under another name or without text", async () => {
    expect([await sends("send_message", { person: "pat", name: "Ada Ray", text: "Hello" }, mismatch, [pat]), await sends("send_message", { person: "pat", name: "Pat Ray", text: " " }, invalid, [])]).toEqual([[], []]);
  });

  test("may be compared by the name alone", () => {
    expect(refusedAt([[...messageTask, "live", "targets", 0, "compare"], [{ field: "name", input: "name" }]])).toEqual([]);
  });

  test("is refused by a compared reply, and unclear after every other one", async () => {
    const input = { person: "pat", name: "Pat Ray", text: "Hello" };
    const answered = (expected: Expect, reply?: { readonly status: number; readonly json?: { readonly [name: string]: string | boolean } }) => sends("send_message", input, expected, [pat, post("/api/messages", { to: "m-7", text: "Hello", token: "t-1" }, reply)]);
    const unclear: Expect = { error: "OutcomeUnknown", write: "maybe_committed" };
    expect(await answered({ error: "UpstreamChanged", write: "rejected" }, { status: 422, json: { sent: false, token: "t-1" } })).toEqual([]);
    for (const reply of [undefined, { status: 422 }, { status: 422, json: { sent: false, token: "t-0" } }, { status: 401 }, { status: 409 }, { status: 429 }, { status: 500 }, { status: 201, json: { id: "x-1", to: "m-8" } }]) expect(await answered(unclear, reply)).toEqual([]);
  });
});

describe("a reply in a conversation", () => {
  const everybody = (...rest: ReadonlyArray<{ readonly id: string; readonly first?: string; readonly last?: string; readonly company?: { readonly name: string } }>) => [{ id: "m-0", first: "Own", last: "Person" }, ...rest];
  const ada = { id: "m-1", first: "Ada", last: "Test" };
  const shop = { id: "c-2", company: { name: "Test Shop" } };
  const mono = { id: "m-3", first: "Mono", last: " " };
  const at = (group: boolean, title: string | null, participants: ReturnType<typeof everybody>) => get("/api/conversations/c-1", { id: "c-1", group, title, people: participants });
  const sent = post("/api/conversations/c-1/messages", { text: "Yes", token: "t-1" }, { status: 201, json: { id: "x-2", token: "t-1" } });
  const replies = (target: Input, live: ReturnType<typeof at>, goesOut: boolean) => sends("reply", { conversation: "c-1", text: "Yes", ...target }, goesOut ? done({ id: "x-2" }) : mismatch, goesOut ? [live, sent] : [live]);

  test("names the only other person, and a company by its name", async () => {
    expect([
      await replies({ name: "Ada Test" }, at(false, null, everybody(ada)), true),
      await replies({ name: "test shop" }, at(false, null, everybody(shop)), true),
      await replies({ name: "Mono" }, at(false, null, everybody(mono)), true),
      await replies({ name: "Own Person" }, at(false, null, everybody(ada)), false),
      await replies({ name: "Ada Test" }, at(true, null, everybody(ada)), false),
      await replies({ name: "Ada Test" }, at(false, null, everybody(ada, shop)), false),
    ]).toEqual([[], [], [], [], [], []]);
  });

  test("names a group by its title or its people, and by how many others there are", async () => {
    const group = at(true, "Lunch", everybody(ada, shop, mono));
    expect([
      await replies({ title: "lunch", count: 3 }, group, true),
      await replies({ people: ["Test Shop", "Ada Test"], count: 3 }, group, true),
      await replies({ title: "Lunch", count: 4 }, group, false),
      await replies({ people: ["Ada Test", "Pat Ray"], count: 3 }, group, false),
      await replies({ people: [], count: 3 }, group, false),
      await replies({ title: "Lunch", people: ["Pat Ray"], count: 3 }, group, false),
      await replies({ text: "Yes" }, group, false),
    ]).toEqual([[], [], [], [], [], [], []]);
  });

  test("is not sent if the signed-in person is missing in the conversation", async () => {
    expect(await sends("reply", { conversation: "c-1", name: "Ada Test", text: "Yes" }, { error: "UpstreamChanged", write: "not_sent" }, [at(false, null, [ada])])).toEqual([]);
  });

  test("is unclear if the reply carries another unique value", async () => {
    const other = post("/api/conversations/c-1/messages", { text: "Yes", token: "t-1" }, { status: 201, json: { id: "x-2", token: "t-0" } });
    expect(await sends("reply", { conversation: "c-1", name: "Ada Test", text: "Yes" }, { error: "OutcomeUnknown", write: "maybe_committed" }, [at(false, null, everybody(ada)), other])).toEqual([]);
  });
});

describe("a change that the site may not need", () => {
  test("ends with the state of the live read and sends nothing", async () => {
    const relation = (value: string) => get("/api/people/pat", { id: "pat", member: "m-7", name: "Pat Ray", relation: value });
    const input = { person: "pat", name: "Pat Ray" };
    expect([
      await sends("invite", input, { result: { state: "already_connected" }, write: "not_sent" }, [relation("CONNECTED")]),
      await sends("invite", input, { result: { state: "already_invited" }, write: "not_sent" }, [relation("PENDING")]),
      await sends("invite", input, done({ to: "m-7" }), [relation("NONE"), post("/api/invitations", { to: "m-7" }, { status: 201, json: { to: "m-7" } })]),
    ]).toEqual([[], [], []]);
  });

  test("finds its row in a list, and takes an empty reply as done", async () => {
    const row = (id: string, name: string) => ({ id, name, invitation: `i-${id}`, secret: `s-${id}` });
    const received = (...rows: ReadonlyArray<ReturnType<typeof row>>) => get("/api/invitations", { elements: rows });
    const accepted = (reply: { readonly status: number; readonly json?: { readonly id: string } }) => post("/api/invitations/i-pat", { secret: "s-pat" }, reply);
    const input = { person: "pat", name: "Pat Ray" };
    expect([
      await sends("accept", input, done({}), [received(row("ada", "Ada Test"), row("pat", "Pat Ray")), accepted({ status: 200 })]),
      await sends("accept", input, { error: "OutcomeUnknown", write: "maybe_committed" }, [received(row("pat", "Pat Ray")), accepted({ status: 200, json: { id: "x" } })]),
      await sends("accept", input, { result: { state: "no_open_invitation" }, write: "not_sent" }, [received(row("ada", "Ada Test"))]),
      await sends("accept", input, mismatch, [received(row("pat", "Ada Test"))]),
      await sends("accept", input, { error: "UpstreamChanged", write: "not_sent" }, [received(row("pat", "Pat Ray"), row("pat", "Pat Ray"))]),
    ]).toEqual([[], [], [], [], []]);
  });

  test("compares a wish that was left out with its default, in the one element that has the value", async () => {
    const dismissed = (action: string, ...included: ReadonlyArray<{ readonly [name: string]: string | boolean }>) => post(`/api/jobs/j-1?action=${action}`, undefined, { status: 200, json: { included } });
    const unclear: Expect = { error: "OutcomeUnknown", write: "maybe_committed" };
    expect([
      await sends("dismiss_job", { job: "j-1" }, done({}), [dismissed("dismiss", { kind: "job" }, { dismissed: true })]),
      await sends("dismiss_job", { job: "j-1", undo: true }, done({}), [dismissed("undoDismiss", { dismissed: false })]),
      await sends("dismiss_job", { job: "j-1" }, unclear, [dismissed("dismiss", { dismissed: false })]),
      await sends("dismiss_job", { job: "j-1" }, unclear, [dismissed("dismiss", { dismissed: true }, { dismissed: true })]),
      await sends("dismiss_job", { job: "j-1" }, unclear, [dismissed("dismiss", { kind: "job" })]),
    ]).toEqual([[], [], [], [], []]);
  });
});

describe("a change by pressing on a page", () => {
  test.each<readonly [string, string, ReadonlyArray<Edit>]>([
    ["no comparison with the page", "/presses/apply/compare", [[[...apply, "compare"], undefined]]],
    ["no page that shows its success", "/presses/apply/proof", [[[...apply, "proof"], undefined]]],
    ["a form and a button that both submit", "/presses/apply/submit", [[[...apply, "submit"], { select: "button" }]]],
    ["nothing that submits", "/presses/archive/submit", [[[...archive, "submit"], undefined]]],
    ["a form without answers", "/presses/apply/form/answers", [[[...apply, "form", "answers"], undefined]]],
    ["answers that are no texts", "/presses/apply/form/answers", [[[...apply, "input", "properties", "answers"], { type: "object" }]]],
    ["a next button that also submits", "/presses/apply/form/dialogs/0/submit", [[[...apply, "form", "dialogs", 0, "submit", "text"], ["Review", "Next"]]]],
    ["a next button that submits at one of its texts", "/presses/apply/form/dialogs/0/submit", [[[...apply, "form", "dialogs", 0, "submit", "text"], ["Submit application", "Review"]]]],
    ["a next button with any text beside the one that submits", "/presses/apply/form/dialogs/0/submit", [[[...apply, "form", "dialogs", 0, "next", "text"], undefined]]],
    ["a discard button that also submits", "/presses/apply/form/dialogs/0/discard/0", [[[...apply, "form", "dialogs", 0, "discard", 0], { select: "footer button", text: ["Submit application"] }]]],
    ["another key than Escape", "/presses/apply/form/dialogs/0/discard/0/key", [[[...apply, "form", "dialogs", 0, "discard", 0], { key: "Enter" }]]],
    ["a selector that does not parse in a later step", "/presses/apply/form/dialogs/0/discard/1/select", [[[...apply, "form", "dialogs", 0, "discard"], [{ key: "Escape" }, { select: "button:contains(Discard)" }]]]],
    ["a language that is a name", "/presses/apply/language", [[[...apply, "language"], "English"]]],
    ["a checkbox bound to a text", "/presses/apply/form/dialogs/0/uncheck/unless", [[[...apply, "form", "dialogs", 0, "uncheck", "unless"], "title"]]],
    ["a needed request at another site", "/presses/archive/needed/0", [[[...archive, "needed"], ["//other.example/live"]]]],
    ["a needed request with an input in its path", "/presses/apply/needed/1", [[[...apply, "needed"], ["/live/*/form", "/live/{job}"]]]],
    ["a needed request with * in a part of a segment", "/presses/archive/needed/0", [[[...archive, "needed"], ["/live/*.json"]]]],
    ["a row without its link", "/presses/archive/row/link", [[[...archive, "row", "link"], "/jobs/"]]],
    ["a selector that does not parse", "/presses/apply/open/0/select", [[[...apply, "open", 0, "select"], "button:contains(Apply)"]]],
    ["a comparison with an input that it lacks", "/presses/apply/compare/0/input", [[[...apply, "compare", 0, "input"], "company"]]],
    ["a proof on another site", "/presses/apply/proof/path", [[[...apply, "proof", "path"], "//other.example/jobs/{job}/"]]],
    ["a reading press that submits", "/presses/readForm/submit", [[[...readForm, "submit"], { select: "button" }]]],
    ["a reading press without a form", "/presses/readForm/form", [[[...readForm, "form"], undefined]]],
    ["a repeatable reading press", "/presses/readForm/repeatable", [[[...readForm, "repeatable"], true]]],
    ["a stale entity that it lacks", "/presses/apply/invalidates/0/entity", [[[...apply, "invalidates"], [{ entity: "job", key: "job" }]]]],
    ["a stale entity without its input", "/presses/apply/invalidates/0/key", [[[...apply, "invalidates"], [{ entity: "person", key: "person" }]]]],
    ["a reading press that makes something stale", "/presses/readForm/invalidates", [[[...readForm, "invalidates"], [{ entity: "person", key: "job" }]]]],
    ["a press that is not declared", "/tools/apply/task/press", [[["tools", "apply", "task", "press"], "none"]]],
  ])("is refused for %s", (_, pointer, edits) => {
    expect(refusedAt(...edits)).toContain(pointer);
  });

  const input = { job: "j-1", title: "Engineer", answers: { Years: "3" } };
  const at = { press: { url: `${site}/jobs/j-1/` } };
  const years = { label: "Years", kind: "number" as const, required: true, problem: "missing" as const };

  test("is done, asks for answers, or was done before", async () => {
    expect([
      await sends("apply", input, { result: { state: "done" }, write: "committed" }, [{ ...at, did: { state: "done" } }]),
      await sends("apply", input, { result: { state: "needs_answers", fields: [years] }, write: "not_sent" }, [{ ...at, did: { state: "needs_answers", fields: [years] } }]),
      await sends("apply", input, { result: { state: "already_applied" }, write: "not_sent" }, [{ ...at, did: { state: "already_applied" } }]),
    ]).toEqual([[], [], []]);
  });

  test("closes its form with Escape and a button, and asks for a field outside every question by its own label", async () => {
    const phone = { label: "Mobile phone number", kind: "text" as const, required: true, value: "123", problem: "not_named" as const };
    const replayCase = caseOf("apply", input, { result: { state: "needs_answers", fields: [years, phone] }, write: "not_sent" }, [{ ...at, did: { state: "needs_answers", fields: [years, phone] } }]);
    expect(await failuresOf(replayCase, [[...apply, "form", "dialogs", 0, "discard"], [{ key: "Escape" }, { select: "button", text: ["Discard"] }]])).toEqual([]);
  });

  test("takes buttons without a text if each has a selector of its own", () => {
    const dialog = ["presses", "apply", "form", "dialogs", 0] as const;
    expect(() => people([[...dialog, "next"], { select: "[data-next]" }], [[...dialog, "submit"], { select: "[data-submit]" }], [[...dialog, "discard"], [{ select: "[data-close]" }, { select: "[data-discard]" }]])).not.toThrow();
  });

  test("takes a page in its language and in each kind of it", () => {
    const taken = (language: string, pages: ReadonlyArray<string>) => pages.filter((page) => takesLanguage({ language }, page));
    expect([taken("en", ["en", "en-US", "EN-gb", "de", "eng", ""]), taken("en-US", ["en", "en-US", "en-GB"])]).toEqual([["en", "en-US", "EN-gb"], ["en-US"]]);
  });

  test("is unclear if the page was lost after the press, and not sent if the page differs before it", async () => {
    expect([await sends("apply", input, { error: "OutcomeUnknown", write: "maybe_committed" }, [at]), await sends("apply", input, { error: "UpstreamChanged", write: "not_sent" }, [{ ...at, failed: "UpstreamChanged" }])]).toEqual([[], []]);
  });

  test.each<readonly [string, string, ReplayCase, ReadonlyArray<Edit>]>([
    ["a state that the press no longer has", "/cases/0/exchanges/0/did/state", caseOf("apply", input, { result: { state: "already_applied" }, write: "not_sent" }, [{ ...at, did: { state: "already_applied" } }]), [[[...apply, "ends"], undefined]]],
    ["open answers of a reading press", "/cases/0/exchanges/0/did/state", caseOf("get_form", { job: "j-1", title: "Engineer" }, { result: { state: "needs_answers" } }, [{ ...at, did: { state: "needs_answers" } }]), []],
    ["fields of a press without a form", "/cases/0/exchanges/0/did/fields", caseOf("archive_job", { job: "j-1", title: "Engineer" }, { result: { state: "done" }, write: "committed" }, [{ press: { url: `${site}/tracker/?stage=saved` }, did: { state: "done", fields: [years] } }]), []],
  ])("refuses a case with %s", (_, pointer, replayCase, edits) => {
    const bytes = new TextEncoder().encode(JSON.stringify({ format: "ownmcp.cases", version: 1, cases: [replayCase] }));
    expect(Result.match(validateCases(bytes, people(...edits)), { onSuccess: () => [], onFailure: (refusals) => refusals.map((refusal) => refusal.pointer) })).toEqual([pointer]);
    expect(Result.isSuccess(validateCases(new TextEncoder().encode(JSON.stringify({ format: "ownmcp.cases", version: 1, cases: [caseOf("apply", input, { result: { state: "already_applied" }, write: "not_sent" }, [{ ...at, did: { state: "already_applied" } }])] })), people()))).toBe(true);
  });

  test("reads the fields of a form without a change", async () => {
    expect(await sends("get_form", { job: "j-1", title: "Engineer" }, { result: { state: "done", fields: [years] } }, [{ ...at, did: { state: "done", fields: [years] } }])).toEqual([]);
  });

  test("opens the list with its fixed filter", async () => {
    expect(await sends("archive_job", { job: "j-1", title: "Engineer" }, { result: { state: "done" }, write: "committed" }, [{ press: { url: `${site}/tracker/?stage=saved` }, did: { state: "done" } }])).toEqual([]);
  });
});

test("the result of a change lists its states", () => {
  const recipe = people();
  const states = ["invite", "accept", "apply", "get_form", "archive_job"].map((name) => {
    const tool = recipe.document.tools[name];
    if (tool === undefined) throw new Error(`The example has no tool ${name}.`);
    const { properties } = Result.getOrThrow(toolSchemasOf(recipe, name, tool)).output.document as { readonly properties: { readonly state: { readonly enum: ReadonlyArray<string> } } };
    return properties.state.enum;
  });
  expect(states).toEqual([["done", "already_connected", "already_invited"], ["done", "no_open_invitation"], ["done", "already_applied", "needs_answers"], ["done"], ["done"]]);
});

test("the summary of a press names what it makes stale", () => {
  const entitiesOf = (...edits: ReadonlyArray<Edit>) => Result.getOrThrow(summarizeTool(people(...edits), "apply")).entities;
  expect([entitiesOf(), entitiesOf([[...apply, "invalidates"], [{ entity: "person", key: "job" }]])]).toEqual([[], [{ id: "person" }]]);
});
