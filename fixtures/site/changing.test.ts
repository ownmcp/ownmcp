import { afterEach, beforeEach, expect, test } from "bun:test";
import { openConnection, signIn, startSite } from "./harness.ts";
import { type Call, entries, type Turn } from "./site.ts";

let fixture: Awaited<ReturnType<typeof startSite>>;
let headers: Readonly<Record<string, string>>;

beforeEach(async () => {
  fixture = await startSite();
  ({ headers } = await signIn(fixture.site.transportOrigin, "a"));
});

afterEach(async () => {
  await fixture.close();
});

const answerOf = async (answer: Response) => {
  const text = await answer.text();
  return { status: answer.status, body: text === "" ? undefined : (JSON.parse(text) as unknown) };
};

const read = async (path: string) => answerOf(await fetch(`${fixture.site.transportOrigin}/changing/${path}`, { headers }));

const write = async (path: string, body: unknown = {}, more: Readonly<Record<string, string>> = {}) => answerOf(await fetch(`${fixture.site.transportOrigin}/changing/${path}`, { method: "POST", headers: { ...headers, ...more }, body: JSON.stringify(body) }));

const plan = (...turns: readonly Turn[]) => fixture.run(fixture.site.changing.plan(...turns));

const counts = (call: Call) => fixture.run(fixture.site.changing.counts(call));

const changed = () => fixture.run(fixture.site.changing.changed);

const hello = (originToken: string, to = "member-1") => ({ to, text: "Hello", originToken });

const delivered = async () => (await changed()).messages.map(({ account, thread, text, originToken }) => [account, thread, text, originToken]);

test("a person comes with both ids, both names and the relation, and a renamed or swapped one comes at once", async () => {
  const { changing } = fixture.site;
  expect(await read("people/tamsin-vale")).toEqual({ status: 200, body: { id: "tamsin-vale", memberId: "member-1", firstName: "Tamsin", lastName: "Vale-Okeke", relation: "connected" } });
  await fixture.run(changing.swapPeople("tamsin-vale", "bram-tollund"));
  expect(await read("people/tamsin-vale")).toEqual({ status: 200, body: { id: "tamsin-vale", memberId: "member-2", firstName: "Bram", lastName: "Tollundsen", relation: "none" } });
  await fixture.run(changing.rename("tamsin-vale", "Bram", "Other"));
  expect((await read("people/tamsin-vale")).body).toMatchObject({ memberId: "member-2", lastName: "Other" });
  expect((await read("people/nobody")).status).toBe(404);
});

test("a conversation names the own account by the id of the session, people by two names and a company by one", async () => {
  const session = await answerOf(await fetch(`${fixture.site.transportOrigin}/session`, { headers }));
  const own = { id: "a", firstName: "Ada", lastName: "" };
  const tamsin = { id: "member-1", firstName: "Tamsin", lastName: "Vale-Okeke" };
  const bram = { id: "member-2", firstName: "Bram", lastName: "Tollundsen" };
  expect(session.body).toMatchObject({ account: { id: own.id } });
  expect((await Promise.all(["1", "3", "5", "6", "7", "8"].map((id) => read(`threads/thread-${id}`)))).map(({ body }) => body)).toEqual([
    { id: "thread-1", isGroup: false, title: null, participants: [own, tamsin] },
    { id: "thread-3", isGroup: true, title: "Harbour regulars", participants: [own, tamsin, bram, { id: "member-3", firstName: "Ilse", lastName: "Quandtmeyer" }] },
    { id: "thread-5", isGroup: true, title: null, participants: [own, tamsin, bram] },
    { id: "thread-6", isGroup: false, title: null, participants: [own, { id: "company-1", company: { name: "Mosslight Ferries" } }] },
    { id: "thread-7", title: null, participants: [own, { id: "member-3", firstName: "Ilse", lastName: "Quandtmeyer" }] },
    { id: "thread-8", isGroup: false, title: null, participants: [tamsin, bram] },
  ]);
  await fixture.run(fixture.site.changing.swapThreads("thread-1", "thread-4"));
  expect((await read("threads/thread-1")).body).toEqual({ id: "thread-1", isGroup: false, title: null, participants: [own, bram] });
});

test("a message to a person goes into the first conversation with that person alone, or into a new one", async () => {
  expect(await write("messages", { to: "member-1", text: "  Hello \n", originToken: "one" })).toEqual({ status: 201, body: { id: "message-1", originToken: "one", to: "member-1", thread: "thread-1" } });
  expect((await write("messages", hello("two", "member-5"))).body).toMatchObject({ to: "member-5", thread: "thread-9" });
  expect((await write("messages", hello("group", "member-3"))).body).toMatchObject({ to: "member-3", thread: "thread-10" });
  expect(await write("messages", hello("three", "member-99"))).toEqual({ status: 422, body: { error: "refused" } });
  expect(await delivered()).toEqual([["a", "thread-1", "Hello", "one"], ["a", "thread-9", "Hello", "two"], ["a", "thread-10", "Hello", "group"]]);
  expect(await read("threads/thread-1/messages")).toEqual({ status: 200, body: { items: [{ id: "message-1", from: "a", text: "Hello" }] } });
});

test("a reply goes into the named conversation and names the recipient if there is one", async () => {
  const body = { text: "Hello", originToken: "one" };
  expect((await Promise.all(["thread-2", "thread-3"].map((id) => write(`threads/${id}/messages`, body)))).map((answer) => answer.body)).toEqual([
    expect.objectContaining({ originToken: "one", to: "member-1", thread: "thread-2" }),
    expect.objectContaining({ originToken: "one", to: null, thread: "thread-3" }),
  ]);
});

test("a message with a used token arrives again, until the site drops such repeats in the same conversation", async () => {
  for (const token of ["one", "one"]) await write("messages", hello(token));
  expect([await counts("send"), (await changed()).messages.length]).toEqual([{ requests: 2, effects: 2, repeats: 1 }, 2]);
  await fixture.run(fixture.site.changing.dropRepeats);
  expect((await write("messages", hello("one"))).body).toMatchObject({ id: "message-1" });
  await write("threads/thread-4/messages", { text: "Hello", originToken: "one" });
  expect([await counts("send"), await counts("reply"), (await changed()).messages.length]).toEqual([{ requests: 3, effects: 2, repeats: 2 }, { requests: 1, effects: 1, repeats: 1 }, 3]);
});

test.each([
  ["at-once", 1, 1],
  ["never", 0, 0],
  ["late", 0, 1],
] as const)("a message that loses its reply and arrives %s", async (arrives, before, after) => {
  await plan({ call: "send", answers: "lost", arrives });
  expect(await write("messages", hello("one")).catch(() => "lost")).toBe("lost");
  expect((await delivered()).length).toBe(before);
  await fixture.run(fixture.site.changing.arriveLate);
  await fixture.run(fixture.site.changing.arriveLate);
  expect([(await delivered()).length, await counts("send")]).toEqual([after, { requests: 1, effects: after, repeats: 0 }]);
});

test.each([
  ["lost", 1],
  ["lost-and-repeated", 0],
] as const)("the connection of a message that is %s ends after %d bytes, because Chrome sends again after none", async (answers, received) => {
  await plan({ call: "send", answers });
  const connection = await openConnection(fixture.site.transportOrigin);
  expect(await connection.send("POST", "/changing/messages", { headers, body: JSON.stringify(hello("one")) })).toEqual({ status: "closed", received });
});

test("a late message whose repeat came first is dropped by its token", async () => {
  await fixture.run(fixture.site.changing.dropRepeats);
  await plan({ call: "send", answers: "lost", arrives: "late" });
  await write("messages", hello("one")).catch(() => undefined);
  await write("messages", hello("one"));
  await fixture.run(fixture.site.changing.arriveLate);
  expect(await counts("send")).toEqual({ requests: 2, effects: 1, repeats: 1 });
});

test.each([
  ["signed-out", 401],
  ["limited", 429],
  ["broken", 500],
] as const)("a change can be %s before and after it has taken effect, and the next one is done", async (answers, status) => {
  await plan({ call: "send", answers }, { call: "send", answers, arrives: "at-once" });
  const statuses = [await write("messages", hello("one")), await write("messages", hello("two")), await write("messages", hello("three"))].map((answer) => answer.status);
  expect([statuses, (await delivered()).map(([, , , token]) => token)]).toEqual([[status, status, 201], ["two", "three"]]);
});

test("a refused change has no effect and is refused again", async () => {
  await plan({ call: "send", answers: "refused" });
  expect([await write("messages", hello("one")), await write("messages", hello("one"))]).toEqual([{ status: 422, body: { error: "refused" } }, { status: 422, body: { error: "refused" } }]);
  expect(await counts("send")).toEqual({ requests: 2, effects: 0, repeats: 1 });
});

test("a plan for one address leaves the others alone, and a read follows its plan too", async () => {
  await plan({ call: "person", answers: "limited" });
  expect([(await read("threads/thread-1")).status, (await read("people/tamsin-vale")).status, (await read("people/tamsin-vale")).status]).toEqual([200, 429, 200]);
});

test.each(["before", "after"] as const)("a change that is held %s its effect goes on once a test lets it", async (side) => {
  const hold = await fixture.run(fixture.site.stall("send"));
  await plan({ call: "send", answers: "done", holds: { name: "send", side } });
  const answer = write("messages", hello("one"));
  await fixture.run(hold.reached);
  const during = (await delivered()).length;
  await fixture.run(hold.release);
  expect([during, (await answer).status, (await delivered()).length]).toEqual([side === "after" ? 1 : 0, 201, 1]);
});

test("the strict site names the own account of a conversation and of its messages by the id of the session too", async () => {
  await fixture.close();
  fixture = await startSite({ strict: true });
  const { transportOrigin } = fixture.site;
  const strictly = await signIn(transportOrigin, "a");
  const ask = async (path: string, init: RequestInit = {}) => (await fetch(`${transportOrigin}${path}`, { headers: strictly.headers, ...init })).json() as Promise<unknown>;
  const { account } = (await ask("/session")) as { readonly account: { readonly id: string } };
  await ask("/changing/threads/thread-1/messages", { method: "POST", body: JSON.stringify({ text: "Hello", originToken: "one" }) });
  expect(await ask("/changing/threads/thread-1")).toMatchObject({ participants: [{ id: account.id }, { id: "member-1" }] });
  expect(await ask("/changing/threads/thread-1/messages")).toMatchObject({ items: [{ from: account.id, text: "Hello" }] });
});

test("a change that finds the session of another person goes out in the name of that person", async () => {
  await plan({ call: "send", answers: "done", as: "b" });
  await write("messages", hello("one"));
  expect(await delivered()).toEqual([["b", "thread-1", "Hello", "one"]]);
  expect((await answerOf(await fetch(`${fixture.site.transportOrigin}/session`, { headers }))).body).toMatchObject({ account: { id: "b" } });
});

test("an invitation reaches only a person without a relation, and a second one changes nothing", async () => {
  const answers = [];
  for (const to of ["member-2", "member-2", "member-1", "member-3", "member-4", "member-5"]) answers.push(await write("invitations", { to }));
  const done = (to: string) => ({ status: 201, body: { to } });
  const refused = { status: 422, body: { error: "refused" } };
  expect(answers).toEqual([done("member-2"), done("member-2"), refused, refused, refused, done("member-5")]);
  expect([await counts("invite"), (await changed()).relations["bram-tollund"]]).toEqual([{ requests: 6, effects: 1, repeats: 0 }, "pending"]);
});

test("an open invitation is accepted with its own secret and leaves the list", async () => {
  const [rhea, petra] = ((await read("invitations")).body as { readonly items: ReadonlyArray<Readonly<Record<string, string>>> }).items;
  expect([rhea, petra]).toMatchObject([{ id: "rhea-lundqvale", firstName: "Rhea", invitationId: "invitation-1" }, { id: "petra-wexholm", firstName: "Petra", lastName: "Wexholm", invitationId: "invitation-2" }]);
  const accept = (sharedSecret: string | undefined) => write("invitations/invitation-2/accept", { sharedSecret });
  expect([(await accept(rhea?.["sharedSecret"])).status, await accept(petra?.["sharedSecret"]), await accept(petra?.["sharedSecret"])]).toEqual([422, { status: 200, body: undefined }, { status: 200, body: undefined }]);
  expect([await counts("accept"), (await read("invitations")).body]).toEqual([{ requests: 3, effects: 1, repeats: 0 }, { items: [rhea] }]);
});

test("a conversation stays archived until a new message comes", async () => {
  const archive = () => write("threads/thread-3/archive");
  expect([await archive(), await archive(), (await changed()).archived, await counts("archive")]).toEqual([{ status: 200, body: undefined }, { status: 200, body: undefined }, ["thread-3"], { requests: 2, effects: 1, repeats: 0 }]);
  await write("threads/thread-3/messages", { text: "Hello", originToken: "one" });
  expect((await changed()).archived).toEqual([]);
});

test("a job is saved, unsaved and saved", async () => {
  const save = (saved: boolean) => write("jobs/4100000003/saved", { saved });
  expect([await save(true), await save(false), await save(true)]).toEqual(Array.from({ length: 3 }, () => ({ status: 204, body: undefined })));
  expect([(await changed()).saved, await counts("save")]).toEqual([{ a: ["4100000001", "4100000002", "4100000003"], b: ["4100000003"], c: [] }, { requests: 3, effects: 3, repeats: 0 }]);
});

test("a dismissed job says so in one element of a list, and undoing it says so as well", async () => {
  const included = (dismissed: boolean) => ({ status: 200, body: { included: [{ id: "posting-4100000001", title: entries.jobs["4100000001"]?.name }, { id: "state-4100000001", dismissed }, { id: "company-1" }] } });
  expect([await write("jobs/4100000001?action=dismiss"), (await changed()).dismissed, await write("jobs/4100000001?action=undoDismiss"), (await changed()).dismissed]).toEqual([included(true), ["4100000001"], included(false), []]);
});

test("a stranger, a wrong token, a wrong body and an unknown address change nothing", async () => {
  const stranger = await fetch(`${fixture.site.transportOrigin}/changing/messages`, { method: "POST", body: JSON.stringify(hello("one")) });
  const answers = [await write("messages", hello("one"), { "x-csrf-token": "wrong" }), await write("messages", { to: "member-1", text: " ", originToken: "one" }), await write("threads/thread-99/archive"), await write("nothing"), await write("jobs/4100000001?action=sell")];
  expect([stranger.status, ...answers.map(({ status }) => status), await delivered()]).toEqual([401, 403, 400, 404, 404, 404, []]);
});
