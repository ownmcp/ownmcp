import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { FixtureSite } from "@ownmcp.dev/fixture-site";
import type { Dialog, Element, FormField, Press } from "@ownmcp.dev/format/change";
import { Data, Deferred, Duration, Effect, Exit, Fiber, Option, Schema } from "effect";
import { attach } from "../cdp.ts";
import { type HandOver, type Pressed, pagePresser, type PressVisit } from "../page/press.ts";
import type { Answers } from "../page/walk.ts";
import type { Generation } from "../supervisor.ts";
import { account, data, printSamplesAtTheEnd, run, started, waitFor } from "./chrome.ts";
import { after, blank, browser, prepared, readsInOneChrome, servedBy } from "./page-support.ts";

printSamplesAtTheEnd();
readsInOneChrome();

class Paused extends Data.TaggedError("Paused") {}

const job = "4100000001";

const dialog: Dialog = {
  form: `dialog[aria-labelledby="dialog-header"]`,
  question: "[data-question]",
  label: ["label", "p"],
  suggestion: `[role="option"]`,
  next: { select: "footer .next" },
  submit: { select: "footer .submit" },
  discard: [{ key: "Escape" }, { select: "button", text: ["Discard"] }],
  uncheck: { select: `[role="checkbox"][aria-label^="Follow"]`, unless: "follow" },
};

const reads: Press = {
  origin: "https://jobs.example",
  path: "/applying/jobs/{job}/",
  language: "en",
  effect: "read",
  class: "reads",
  weight: 1,
  route: "page",
  input: {},
  open: [{ select: "#state > *", text: ["Easy Apply"] }],
  form: { dialogs: [dialog, { ...dialog, shadow: "#outlet", form: `[role="dialog"]` }] },
};

const applies: Press = { ...reads, effect: "write", class: "changes", compare: [{ select: "main h1", input: "title" }], ends: [{ select: "#state span", text: ["Applied"], state: "already_applied" }] };

type Case = {
  readonly press?: Press;
  readonly at?: "origin" | "transportOrigin";
  readonly visit?: Partial<PressVisit<Paused>>;
  readonly chrome?: (site: Generation) => Generation;
  readonly handOver?: (submit: Parameters<HandOver<Paused>>[0], targetId: string) => ReturnType<HandOver<Paused>>;
};

const late = () => Date.now() + 90_000;

const labelled = (exit: Exit.Exit<Pressed, { readonly _tag: string }>) =>
  Exit.isSuccess(exit) ? (exit.value.kind === "did" ? exit.value.did.state : exit.value.kind) : Option.getOrElse(Option.map(Exit.findErrorOption(exit), ({ _tag }) => _tag), () => (Exit.hasInterrupts(exit) ? "interrupted" : "defect"));

const fieldsOf = (exit: Exit.Exit<Pressed, unknown>): ReadonlyArray<FormField> => (Exit.isSuccess(exit) && exit.value.kind === "did" ? (exit.value.did.fields ?? []) : []);

const forming = (query: string, { press = reads, at = "origin", visit = {}, chrome = (same) => same, handOver = (submit) => submit(late()) }: Case = {}) =>
  Effect.gen(function* () {
    const site = yield* FixtureSite;
    const origin = site[at];
    const own = chrome(browser);
    const presser = yield* pagePresser(own, { account, origin, create: blank(own), prepare: prepared(own) });
    const url = `${origin}/applying/jobs/${job}/?${query}`;
    const pressing = presser.press<Paused>(
      { operation: "form", url, press, notAfter: late(), unpaused: Effect.void, wanted: Effect.void, ...(press.effect === "read" ? {} : { compare: [{ select: "main h1", value: "Route Planner" }], proof: { url, shows: { select: "#state span", text: ["Applied"] } } }), ...visit },
      (submit) => handOver(submit, presser.targetId),
    );
    const seen = Effect.gen(function* () {
      const { applications, openings, discarded, kept } = yield* site.applied;
      const presses = (yield* site.arrivals).flatMap(({ method, path }) => (method === "POST" && path.startsWith("/applying/pressed/") ? [path.replace("/applying/pressed/", "")] : []));
      return { applications, openings: openings.length, discarded: discarded.length, kept: kept.length, presses };
    });
    return { pressing, seen, site, presser };
  });

const ended = (query: string, options?: Case) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { pressing, seen } = yield* forming(query, options);
      const exit = yield* Effect.exit(pressing);
      return { exit, ...(yield* seen) };
    }),
  );

const formed = (query: string, options?: Case) => run(Effect.map(ended(query, options), ({ exit, ...seen }) => ({ label: labelled(exit), fields: fieldsOf(exit), ...seen })));

const draft = { applications: [], openings: 1, discarded: 1, kept: 0 };

const contact: ReadonlyArray<FormField> = [
  { label: "First name", kind: "text", required: true, value: "Ada" },
  { label: "Phone country code", kind: "choice", required: true, value: "Skerry Isles (+999)", options: ["Skerry Isles (+999)", "Lower Fenmark (+998)"] },
  { label: "Mobile phone number", kind: "text", required: true },
  { label: "Email address", kind: "choice", required: true, value: "ada@example.com", options: ["ada@example.com"] },
];

const resume: FormField = { label: "Resume", kind: "choice", required: true, value: "ada-2026.pdf", options: ["ada-2026.pdf", "ada-2024.pdf"] };

const questions: ReadonlyArray<FormField> = [
  { label: "How many years have you planned ferries?", kind: "number", required: true },
  { label: "May you work in the Skerry Isles?", kind: "choice", required: true, options: ["Yes", "No"] },
  { label: "How well do you speak Skerric?", kind: "choice", required: true, options: ["Not at all", "Conversational", "Native"] },
  { label: "A note to the harbour office", kind: "text", required: false },
  { label: "Personal data consent", kind: "checkbox", required: true },
];

describe.each(["dialog", "shadow"])("a form in a %s that is read", (form) => {
  test.each([
    ["a step that asks for more", "contact,review", contact, []],
    ["each kind of question", "questions,review", questions, []],
    ["its last step", "resume,review", [resume], ["next"]],
    ["a step that the site lets nobody leave", "unmarked,review", [{ label: "Which tide suits you?", kind: "text", required: false }], ["next"]],
    ["a suggestion", "place,review", [{ label: "Location (city)", kind: "suggestion", required: true }], []],
  ] as const)("gives its fields up to %s, and its draft is discarded", async (_, steps, fields, presses) => {
    expect(await formed(`form=${form}&steps=${steps}`)).toEqual({ label: "done", fields: [...fields], ...draft, presses: ["open", ...presses, "escape", "discard"] });
  }, 60_000);

  test.each([
    ["asks for a file", "steps=file,review"],
    ["has a question without a name", "steps=unnamed,review"],
    ["turns its button into the one that submits", "steps=resume,review&next-turns"],
  ])("gives no field if it %s, and its draft is discarded", async (_, query) => {
    expect(await formed(`form=${form}&${query}`)).toEqual({ label: "changed", fields: [], ...draft, presses: ["open", "escape", "discard"] });
  }, 60_000);

  test("is never submitted by a button that looks like the next one", async () => {
    expect(await formed(`form=${form}&steps=resume,review&submit-is-next`)).toMatchObject({ label: "done", fields: [resume], ...draft });
  }, 60_000);

  test("gives no field if its draft stays open", async () => {
    expect(await formed(`form=${form}&steps=resume,review&stays-open`)).toEqual({ label: "draft", fields: [], applications: [], openings: 1, discarded: 0, kept: 0, presses: ["open", "next", "escape"] });
  }, 60_000);
});

const given = { "First name": "Ada", "Phone country code": "Lower Fenmark (+998)", "Mobile phone number": "0999 123", "Email address": "ada@example.com" };

const answers = { "How many years have you planned ferries?": "7", "May you work in the Skerry Isles?": "No", "How well do you speak Skerric?": "Native", "A note to the harbour office": "I like fog.", "Personal data consent": "yes" };

const place = { "Location (city)": "Port Hollin, Lower Fenmark" };

const everything = { ...given, ...answers, ...place, Resume: "ada-2024.pdf" };

const followed = (value: "yes" | "no") => ({ "Follow this company to stay up to date with its page": value });

const applied = (query: string, sent: Answers, { visit = {}, ...options }: Case = {}) => formed(query, { press: applies, visit: { answers: sent, ...visit }, ...options });

describe.each(["dialog", "shadow"])("a form in a %s that is submitted", (form) => {
  test.each([["no", {}], ["yes", { keepsBox: true }]] as const)("is sent once with every answer, and its company is followed: %s", async (value, visit) => {
    const seen = await applied(`form=${form}&steps=contact,place,resume,questions,review`, everything, { visit });
    expect({ ...seen, presses: seen.presses.filter((name) => name === "submit") }).toEqual({ label: "done", fields: [], applications: [{ job, answers: { ...everything, "First name": "Ada ", ...followed(value) } }], openings: 1, discarded: 0, kept: 0, presses: ["submit"] });
  }, 90_000);

  const wrong = (fields: ReadonlyArray<FormField>) => fields.flatMap(({ label, problem, options }) => (problem === undefined ? [] : [[label, problem, ...(options === undefined ? [] : [options])]]));

  test.each([
    ["names no answer for a value that stands there", "resume,review", {}, [["Resume", "not_named", ["ada-2026.pdf", "ada-2024.pdf"]]]],
    ["leaves out what is required", "questions,review", { ...answers, "How many years have you planned ferries?": " ", "Personal data consent": "no" }, [["How many years have you planned ferries?", "missing"], ["Personal data consent", "missing"]]],
    ["takes an option that is not there", "resume,review", { Resume: "ada-2025.pdf" }, [["Resume", "unknown_option", ["ada-2026.pdf", "ada-2024.pdf"]]]],
    ["takes an option of a list that is not there", "questions,review", { ...answers, "How well do you speak Skerric?": "A little" }, [["How well do you speak Skerric?", "unknown_option", ["Not at all", "Conversational", "Native"]]]],
    ["takes a place that is not offered", "place,review", { "Location (city)": "Port Hollin" }, [["Location (city)", "unknown_option", ["Port Hollin, Skerry Isles", "Port Hollin, Lower Fenmark"]]]],
    ["takes a place that nobody offers", "place,review", { "Location (city)": "Nowhere" }, [["Location (city)", "unknown_option", []]]],
    ["answers a question that is not there", "resume,review", { Resume: "ada-2024.pdf", "Do you own a boat?": "Yes" }, [["Do you own a boat?", "unknown_field"]]],
    ["has problems in two steps", "resume,contact,review", { ...given, "Email address": "bo@example.com" }, [["Resume", "not_named", ["ada-2026.pdf", "ada-2024.pdf"]], ["Email address", "unknown_option", ["ada@example.com"]]]],
  ] as const)("is discarded and gives its problems if the call %s", async (_, steps, sent, problems) => {
    const { label, fields, presses, ...seen } = await applied(`form=${form}&steps=${steps}`, sent);
    expect({ label, problems: wrong(fields), ...seen }).toEqual({ label: "needs_answers", problems: problems.map((problem) => [...problem]), ...draft });
    expect(presses).not.toContain("submit");
  }, 90_000);

  test.each([
    ["asks more once it goes on", "steps=resume,review&changes=next"],
    ["asks for a file", "steps=resume,file,review"],
    ["turns its button into the one that submits", "steps=resume,review&next-turns"],
  ])("is discarded if it %s", async (_, query) => {
    const { presses, ...seen } = await applied(`form=${form}&${query}`, { Resume: "ada-2024.pdf" });
    expect(seen).toEqual({ label: "changed", fields: [], ...draft });
    expect(presses).not.toContain("submit");
  }, 90_000);

  test("waits for a slow list of places", async () => {
    expect((await applied(`form=${form}&steps=place,review&delay=2500`, place)).applications).toEqual([{ job, answers: { ...place, ...followed("no") } }]);
  }, 90_000);

  test("gives the question that it asks only when it is opened again", async () => {
    const query = `form=${form}&steps=resume,review&changes=opening`;
    const seen = await run(
      Effect.gen(function* () {
        const read = yield* ended(query);
        const exit = yield* ended(query, { press: applies, visit: { answers: { Resume: "ada-2024.pdf" } } });
        return [fieldsOf(read.exit).map(({ label }) => label), labelled(exit.exit), wrong(fieldsOf(exit.exit)), exit.applications];
      }),
    );
    expect(seen).toEqual([["Resume"], "needs_answers", [["Do you own a boat?", "missing", ["Yes", "No"]]], []]);
  }, 90_000);

  const inForm = form === "dialog" ? "document" : `document.querySelector("#outlet").shadowRoot`;

  const evaluated = (targetId: string, expression: string) => Effect.ignore(Effect.flatMap(attach(browser, targetId), ({ id }) => browser.call("Runtime.evaluate", { expression }, id)));

  test.each([
    ["another answer stands there", `${inForm}.querySelector("[data-question] input[type=text]").value = "Bo"`],
    ["a question is added", `${inForm}.querySelector("footer").insertAdjacentHTML("beforebegin", '<label for="more">More</label><input id="more">')`],
    ["the company is followed again", `${inForm}.querySelector("[role=checkbox]").click()`],
    ["a second button submits", `${inForm}.querySelector("footer").append(${inForm}.querySelector(".submit").cloneNode(true))`],
    ["its text names another company", `${inForm}.querySelector("footer").insertAdjacentText("beforebegin", "It goes to the lamp factory.")`],
    ["its job is another one", `document.querySelector("h1").textContent = "Lamp Keeper"`],
  ])("is discarded if %s while it is handed over", async (_, script) => {
    const seen = await applied(`form=${form}&steps=single`, { "First name": "Ada" }, { handOver: (submit, targetId) => Effect.andThen(evaluated(targetId, script), submit(late())) });
    expect(seen).toEqual({ label: "changed", fields: [], ...draft, presses: ["open", "escape", "discard"] });
  }, 90_000);

  test.each([
    ["the handover refuses it", "Paused", { handOver: () => Effect.fail(new Paused()) }],
    ["the handover leaves it", "unread", { handOver: () => Effect.void }],
    ["the time of the handover has passed", "late", { handOver: (submit) => submit(Date.now() - 1) }],
  ] satisfies ReadonlyArray<readonly [string, string, Case]>)("is discarded if %s", async (_, label, options) => {
    const { presses, ...seen } = await applied(`form=${form}&steps=resume,review`, { Resume: "ada-2024.pdf" }, options);
    expect(seen).toEqual({ label, fields: [], ...draft });
    expect(presses).not.toContain("submit");
  }, 90_000);

  test.each([
    ["is paused", (stop: Effect.Effect<never, Paused>) => stop, "Paused"],
    ["is cancelled", () => Effect.never, "interrupted"],
  ] as const)("is discarded if its call %s while the form is open", async (_, ending, label) => {
    const seen = await run(
      Effect.gen(function* () {
        let count = 0;
        const stopped = yield* Deferred.make<void>();
        const unpaused = Effect.suspend(() => ((count += 1) < 3 ? Effect.void : Effect.andThen(Deferred.succeed(stopped, undefined), ending(Effect.fail(new Paused())))));
        const { pressing, seen } = yield* forming(`form=${form}&steps=contact,review`, { press: applies, visit: { answers: given, unpaused } });
        const fiber = yield* Effect.forkScoped(pressing);
        yield* Deferred.await(stopped);
        if (label === "interrupted") yield* Fiber.interrupt(fiber);
        const { presses, ...rest } = yield* Effect.flatMap(Effect.exit(Fiber.await(fiber)), () => seen);
        return [labelled(yield* Fiber.await(fiber)), rest, presses.includes("submit")];
      }),
    );
    expect(seen).toEqual([label, draft, false]);
  }, 90_000);

  test.each([
    ["ignores it", "ignored", []],
    ["refuses it", "refused", []],
  ])("has an unknown outcome if the site %s", async (_, reply, applications) => {
    const { label, presses, ...seen } = await applied(`form=${form}&steps=resume,review&answers=${reply}`, { Resume: "ada-2024.pdf" });
    expect([label, seen.applications, seen.discarded, presses.filter((name) => name === "submit").length]).toEqual(["ReplyLost", applications, 0, 1]);
  }, 90_000);

  test("is sent once by a site whose answer gets lost", async () => {
    const { label, applications } = await applied(`form=${form}&steps=resume,review&answers=lost`, { Resume: "ada-2024.pdf" }, { at: "transportOrigin" });
    expect([label, applications.length]).toEqual(["done", 1]);
  }, 90_000);
});

test("a job that somebody has applied to gives its state, and nothing is pressed", async () => {
  const query = "steps=resume,review";
  const seen = await run(
    Effect.gen(function* () {
      const options = { press: applies, visit: { answers: { Resume: "ada-2024.pdf" } } };
      const first = yield* ended(query, options);
      const second = yield* ended(query, options);
      return [labelled(first.exit), labelled(second.exit), second.applications.length, second.presses.length - first.presses.length];
    }),
  );
  expect(seen).toEqual(["done", "already_applied", 1, 0]);
}, 90_000);

test("a button that leads to another site opens no form", async () => {
  expect(await applied("form=away", given)).toMatchObject({ label: "OriginDenied", applications: [], openings: 0, presses: ["open"] });
}, 90_000);

const isSubmit = (method: string, params: object | undefined) => method === "Input.dispatchMouseEvent" && params !== undefined && "type" in params && params.type === "mousePressed";

test("a form has an unknown outcome if Chrome dies with the press that submits it", async () => {
  const seen = await run(
    Effect.gen(function* () {
      const own = yield* started(yield* data);
      yield* blank(own);
      let isHanded = false;
      const chrome = (): Generation => ({
        ...own,
        call: (method, params, sessionId, within) => {
          const sent = own.call(method, params, sessionId, within);
          return isHanded && isSubmit(method, params) ? Effect.tap(sent, () => Effect.sync(() => void process.kill(own.pid, "SIGKILL"))) : sent;
        },
      });
      const { pressing, seen } = yield* forming("steps=resume,review", { press: applies, chrome, visit: { answers: { Resume: "ada-2024.pdf" } }, handOver: (submit) => Effect.andThen(Effect.sync(() => void (isHanded = true)), submit(late())) });
      return { label: labelled(yield* Effect.exit(pressing)), ...(yield* seen) };
    }),
  );
  expect(seen).toMatchObject({ label: "ReplyLost", discarded: 0 });
}, 90_000);

test("a form is not sent if Chrome dies before the press that submits it", async () => {
  const seen = await run(
    Effect.gen(function* () {
      const own = yield* started(yield* data);
      yield* blank(own);
      const { pressing, seen } = yield* forming("steps=resume,review", { press: applies, chrome: () => own, visit: { answers: { Resume: "ada-2024.pdf" } }, handOver: (submit) => Effect.andThen(Effect.sync(() => void process.kill(own.pid, "SIGKILL")), Effect.andThen(own.ended, submit(late()))) });
      return { label: labelled(yield* Effect.exit(pressing)), ...(yield* seen) };
    }),
  );
  expect(seen).toMatchObject({ label: "draft", applications: [] });
}, 90_000);

type Shown = { readonly chrome?: (same: Generation) => Generation; readonly routes?: Parameters<typeof servedBy>[0]; readonly handOver?: Case["handOver"]; readonly isPosted?: true; readonly shows?: Element };

const shownForm = (fields: string, press: Press, visit: Partial<PressVisit<Paused>> = {}, { chrome = (same) => same, routes = {}, handOver = (submit) => submit(late()), isPosted, shows = { select: "#state span", text: ["Applied"] } }: Shown = {}) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const sent: Array<string> = [];
        const page = () => `<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body><main><h1>Route Planner</h1><div id="state">${sent.length > 0 ? "<span>Applied</span>" : "<button>Easy Apply</button>"}</div><button onclick="fetch('/sent?discarded')">Discard</button></main>
<dialog aria-labelledby="dialog-header">${isPosted === true ? `<form method="post" action="/sent">` : ""}${fields}<footer><button class="submit">Submit application</button></footer></dialog><script>
const dialog = document.querySelector("dialog");
document.querySelector("#state button")?.addEventListener("click", () => dialog.showModal());
if (!dialog.querySelector("form[action]")) document.querySelector(".submit").addEventListener("click", () => fetch("/sent?" + [...dialog.querySelectorAll("input, select, textarea")].filter((field) => !["radio", "checkbox"].includes(field.type) || field.checked).map((field) => field.id + "=" + encodeURIComponent(field.value)).join("&")));
</script></body></html>`;
        const site = yield* servedBy({ "/": () => ({ headers: { "content-type": "text/html" }, body: page() }), "/sent": ({ search }) => (sent.push(decodeURIComponent(search)), { body: "" }), ...routes });
        const own = chrome(browser);
        const presser = yield* pagePresser(own, { account, origin: site.origin, create: blank(own), prepare: prepared(own) });
        const url = `${site.origin}/`;
        const exit = yield* Effect.exit(presser.press<Paused>({ operation: "form", url, press, notAfter: late(), unpaused: Effect.void, wanted: Effect.void, ...(press.effect === "read" ? {} : { compare: [{ select: "main h1", value: "Route Planner" }], proof: { url, shows } }), ...visit }, (submit) => handOver(submit, presser.targetId)));
        return { label: labelled(exit), fields: fieldsOf(exit), sent };
      }),
    ),
  );

const own = (tag: string, inner: string, { mode = "open", isInForm = false } = {}) =>
  `<script>customElements.define("${tag}", class extends HTMLElement {
  static formAssociated = ${isInForm};
  connectedCallback() {
    this.attachShadow({ mode: "${mode}" }).innerHTML = \`${inner}\`;
    if (${isInForm}) this.attachInternals().setFormValue("5");
  }
});</script>`;

const name = `<label>Name<input id="n"></label>`;

const share = (style: string) => `<label style="${style}"><input type="checkbox" checked> Share my profile</label>`;

const inForm = (tag: string, inner: string, { mode = "open", more = "", slot = "" } = {}) => `<form>${name}<${tag}${more}>${slot}</${tag}></form>${own(tag, inner, { mode, isInForm: true })}`;

const inQuestion = (title: string, inner: string) => `<div data-question><p>${title}</p>${inner}</div>`;

const inPage = (targetId: string, expression: string) => Effect.orDie(Effect.flatMap(attach(browser, targetId), ({ id }) => browser.call("Runtime.evaluate", { expression }, id)));

const small = `<style>.bare { position: absolute; width: 0; height: 0; opacity: 0; } .bare + label { display: inline-block; width: 24px; height: 20px; background: #888; }</style>`;

const bare = (id: string, option: string, more = "") => `<div><div><input class="bare" type="radio" id="${id}" value="${id}"${more}><label for="${id}"></label></div><div><p>${option}</p></div></div>`;

const english = `${small}<div data-question><p>How well do you speak English?<span aria-hidden="true">*</span></p>${["a", "b"].map((id) => bare(id, id === "a" ? "A little" : "Well", ' name="english" aria-label="How well do you speak English?"')).join("")}</div>`;

const days = `<fieldset><legend>Which days suit you?</legend>${["Monday", "Tuesday", "Friday"].map((day) => `<label><input type="checkbox" id="${day}" value="${day}"${day === "Friday" ? "" : " checked"}> ${day}</label>`).join("")}</fieldset>`;

describe("a form of another make", () => {
  test.each([
    ["options that only a small mark shows", english, { label: "How well do you speak English?", kind: "choice", required: true, options: ["A little", "Well"] }],
    ["several boxes under a legend", days, { label: "Which days suit you?", kind: "choices", required: false, value: "Monday\nTuesday", options: ["Monday", "Tuesday", "Friday"] }],
    ["a name that another element gives", `<h3 id="t"><b>S</b>alary <i>in crowns</i> *</h3><input id="s" aria-labelledby="t" value=" 12 ">`, { label: "Salary in crowns", kind: "text", required: true, value: "12" }],
    ["a name that stands there twice", `<label for="c"><span aria-hidden="true">City</span><span>City</span></label><textarea id="c" aria-required="true"></textarea>`, { label: "City", kind: "text", required: true }],
    ["a list with an entry nobody can take", `<label for="l">Level</label><select id="l"><option value="">Choose</option><option value="1">One</option><option value="2" disabled>Two</option></select>`, { label: "Level", kind: "choice", required: false, value: "Choose", options: ["Choose", "One"] }],
    ["a list whose first entry only asks to choose", `<label for="l">Level</label><select id="l"><option value="" disabled selected>Choose</option><option value="1">One</option></select>`, { label: "Level", kind: "choice", required: false, options: ["One"] }],
    ["a star that only its style draws", `<style>.must::before { content: "* must " }</style><label for="c" class="must">City</label><input id="c">`, { label: "City", kind: "text", required: true }],
    ["a field that nobody can change", `<label>Salary<input value="30000" disabled></label>`, { label: "Salary", kind: "text", required: false, value: "30000" }],
    ["a star inside its name", `<label>Hotel class (3* to 5*)<input></label>`, { label: "Hotel class (3* to 5*)", kind: "text", required: false }],
    ["a star before a note in brackets", `<label>Salary (* before taxes)<input></label>`, { label: "Salary (* before taxes)", kind: "text", required: false }],
    ["a star that its style hides", `<style>label::after { content: " *"; display: none }</style><label for="c">City</label><input id="c">`, { label: "City", kind: "text", required: false }],
    ["a star of its own inside its name", `<label>City<b>*</b> of birth<input></label>`, { label: "City* of birth", kind: "text", required: true }],
    ["a file field that nobody sees and nothing names", `${name}<input type="file" style="display:none">`, { label: "Name", kind: "text", required: false }],
    ["a button that the site makes itself", `<form>${name}<own-button></own-button></form>${own("own-button", "<button>Cancel</button>", { isInForm: true })}`, { label: "Name", kind: "text", required: false }],
    ["an open list of places for its field", `<label>City<input role="combobox" aria-controls="places" value="Oslo"></label><ul id="places" role="listbox"><li role="option" aria-selected="true">Oslo</li></ul>`, { label: "City", kind: "suggestion", required: false, value: "Oslo" }],
    ...["Email*:", "Email *:", "Email* (work)", "Email (*)", "Email * of the office", "Email* We never share it", "Email* / E-Mail", "Email* (work) address", "Email (work)* address", "*Email", "Phone 2* Mobile", "Email*We never share it"].map((label) => [`the star of ${label}`, `<label>${label}<input></label>`, { label, kind: "text", required: true }] as const),
    ["a button that the site makes itself, without one inside", inForm("own-plain-button", "<span>Cancel</span>"), { label: "Name", kind: "text", required: false }],
    ["a card that keeps an empty field hidden", `${name}<own-card></own-card>${own("own-card", "<p>Ada Brook</p><div hidden><input></div>")}`, { label: "Name", kind: "text", required: false }],
    ["a hidden field without a value", inQuestion("City", `<input><input type="hidden" name="city">`), { label: "City", kind: "text", required: false }],
    ["a picked entry as a text beside its empty field", inQuestion("Country", `<div><div>Germany</div><div><input role="combobox" aria-autocomplete="list"></div><button>Clear</button></div>`), { label: "Country", kind: "suggestion", required: false, value: "Germany" }],
    ["a faded list field in a faded box", `${name}<div style="opacity:0"><input role="combobox" aria-autocomplete="list" aria-label="Country" style="opacity:0"></div>`, { label: "Name", kind: "text", required: false }],
    ["a hint beside an empty field", inQuestion("Country", `<div><div id="hint">Choose</div><div><input role="combobox" aria-autocomplete="list" aria-describedby="hint"></div></div>`), { label: "Country", kind: "suggestion", required: false }],
    ["a hidden field with the name of its box", inQuestion("Alerts", `<input type="hidden" name="alerts" value="0"><input type="checkbox" name="alerts" value="1" aria-label="Alerts">`), { label: "Alerts", kind: "checkbox", required: false }],
    ["files beside a button for another one", `<div data-question><p>Resume</p><label><input type="radio" name="r" checked>ada.pdf</label><label>Upload<input type="file"></label></div>`, { label: "Resume", kind: "choice", required: false, value: "ada.pdf", options: ["ada.pdf"] }],
  ] as const)("is read if it has %s", async (_, fields, field) => {
    expect(await shownForm(fields, reads)).toEqual({ label: "done", fields: [field as FormField], sent: [] });
  }, 60_000);

  test.each([
    ["two questions with one name", `<input aria-label="Name"><input aria-label="NAME ">`],
    ["a date", `<label>Start<input type="date"></label>`],
    ["a password", `<label>Password<input type="password"></label>`],
    ["a list that takes several", `<label for="m">Cities</label><select id="m" multiple><option value="1">One</option></select>`],
    ["a field that the page draws by itself", `<p>Note</p><div contenteditable="true">Text</div>`],
    ["a switch without a field", `<div role="switch" aria-label="Alerts">On</div>`],
    ["a page inside it", `<label>Name<input></label><iframe srcdoc="<input>"></iframe>`],
    ["a field inside a part of its own", `<div id="part"></div><script>document.querySelector("#part").attachShadow({ mode: "open" }).innerHTML = "<input aria-label='Name'>"</script>`],
    ["a box that nobody sees inside a part of its own", `${name}<own-box>Share my profile</own-box>${own("own-box", `<label><input type="checkbox" checked style="opacity:0"><slot></slot></label>`)}`],
    ["a field that the site makes itself", `<form>${name}<own-stars></own-stars></form>${own("own-stars", "&#9733;&#9733;&#9733;", { mode: "closed", isInForm: true })}`],
    ["a drawn list with a picked entry", `${name}<p>Language</p><ul role="listbox"><li role="option" aria-selected="true">Skerric</li></ul>`],
    ["a drawn switch over an empty hidden field", name + inQuestion("Share my profile", `<span>Off</span><input type="hidden" name="share">`)],
    ["picked entries under a field that filters them", name + inQuestion("Skills", `<input role="combobox" aria-controls="skills"><ul id="skills" role="listbox" aria-multiselectable="true"><li role="option" aria-selected="true">Welding</li></ul>`)],
    ["a box that floats inside a part of its own", inForm("own-box", share("float:left"))],
    ["a box that floats inside a closed part of its own", inForm("own-box", share("float:left"), { mode: "closed" })],
    ["a box that its page places inside a part of its own", `${name}<own-box></own-box>${own("own-box", share("position:absolute"))}`],
    ["a part of its own that has no box", inForm("own-box", share(""), { more: ` style="display:contents"` })],
    ["a choice that the site makes itself around a field", inForm("own-choice", "<b>A friend</b> Other: <slot></slot>", { more: ` name="source"`, slot: `<input aria-label="Other">` })],
    ["a button that the site makes itself and that has a name", inForm("own-share-button", `<button type="button">Share my profile</button>`, { more: ` name="share"` })],
    ["a switch that the site calls a button", inForm("own-toggle-button", `<button type="button">Share my profile</button>`)],
    ["a hidden file field that must be filled", `${name}<input type="file" style="display:none" required>`],
    ["a hidden file field in a part with a text", `${name}<div><span>Drop your resume here</span><input type="file" style="display:none"></div>`],
    ["an option without a name", `<fieldset><legend>Boat</legend><div><input type="radio" name="b"></div><div><input type="radio" name="b">Yes</div></fieldset>`],
    ["a dialog that asks something", `<div role="alertdialog">Is it you?</div>`],
    ["a list under a drawn one", `<div data-question style="position:relative"><p>Share it?</p><div>Yes</div><select style="opacity:0;position:absolute"><option value="yes">Yes</option></select></div>`],
    ["two buttons as a choice", `<p>Do you need a visa?</p><button aria-pressed="true">No</button><button aria-pressed="false">Yes</button><input type="hidden" value="no">`],
    ["a question with buttons and no field", `<div data-question><p>Do you need a visa?</p><button>No</button><button>Yes</button></div>`],
    ["a button for a file whose field is hidden", `<p>Resume</p><input type="file" style="display:none"><button>Upload resume</button>`],
    ["a label whose field is hidden", `<label for="h">Share my profile</label><select id="h" style="display:none"><option value="">Choose</option><option value="yes">Yes</option></select>`],
    ["a hidden field with a value that no question names", `<select style="display:none"><option value="yes">Yes</option></select>`],
    ["a field of its own beside its box", `<form id="apply"></form><script>addEventListener("DOMContentLoaded", () => {
  document.querySelector(".submit").setAttribute("form", "apply");
  document.body.insertAdjacentHTML("beforeend", '<label>Share my profile<select form="apply"><option value="yes">Yes</option></select></label>');
});</script>`],
    ["two questions with one name for a choice each", `<fieldset><legend>How you work</legend>${["place", "hours"].map((name) => `<label><input type="radio" name="${name}">First</label><label><input type="radio" name="${name}">Second</label>`).join("")}</fieldset>`],
  ])("gives no field if it has %s", async (_, fields) => {
    expect(await shownForm(fields, reads)).toEqual({ label: "changed", fields: [], sent: [] });
  }, 60_000);

  const row = (attributes: string, value = "careers") => `<div data-question ${attributes}><input type="hidden" id="h" name="input_6" value="${value}"></div>`;

  const box = `<label><input type="checkbox" id="m" name="mail" value="1" checked> Mail me</label>`;

  test.each([
    ["a unit", inQuestion("Salary", `<input id="s"> EUR<input type="hidden" id="u" name="currency" value="EUR">`), { Salary: "500" }, [["Salary: currency", "EUR"]], "?s=500&u=EUR"],
    ["a number for the question", inQuestion("Profile", `<input type="hidden" id="q" name="answers[0][id]" value="41"><input id="p" name="answers[0][text]">`), {}, [["Profile: answers[0][id]", "41"]], "?q=41&p="],
    ["a short value under a name that often holds a key", inQuestion("Day", `<input id="d"><input type="hidden" id="h" name="session" value="morning">`), {}, [["Day: session", "morning"]], "?d=&h=morning"],
    ["a place that already stands there", inQuestion("City", `<input id="c" value="Oslo"><input type="hidden" id="code" name="city" value="7">`), { City: "Oslo" }, [["City: city", "7"]], "?c=Oslo&code=7"],
    ["the text that stands there too", inQuestion("City", `<input id="c" value="Oslo"><input type="hidden" id="code" name="city" value="Oslo">`), { City: "Oslo" }, [["City: city", "Oslo"]], "?c=Oslo&code=Oslo"],
    ["two entries with the name of their field", inQuestion("Skills", `<span>Welding</span><input type="hidden" id="a" name="skills[]" value="w"><span>Rigging</span><input type="hidden" id="b" name="skills[]" value="r"><input id="s" name="skills[]">`), {}, [["Skills: skills[]", "w"], ["Skills: skills[] 2", "r"]], "?a=w&b=r&s="],
    ["a switch beside a box with its value", inQuestion("Alerts", `${box}<div>Share my profile <input type="hidden" id="h" name="share" value="1"></div>`), { "Mail me": "yes" }, [["Mail me: share", "1"]], "?m=1&h=1"],
    ["a value with the name of its box", inQuestion("Alerts", `${box}<input type="hidden" id="h" name="mail" value="weekly">`), { "Mail me": "yes" }, [["Mail me: mail", "weekly"]], "?m=1&h=weekly"],
    ["a row that nobody sees", name + row("hidden"), {}, [["input_6", "careers"]], "?n=&h=careers"],
    ["an empty row with room around it", name + row(`style="padding:10px"`), {}, [["input_6", "careers"]], "?n=&h=careers"],
    ["a row with the name of a field", `<label>Input_6<input id="n"></label>${row("hidden")}`, {}, [["input_6 2", "careers"]], "?n=&h=careers"],
    ["a question that nobody sees", `${name}<div data-question hidden><p>Visa *</p><input id="v" aria-label="Visa"><input type="hidden" id="h" name="visa_id" value="3"></div>`, {}, [["Visa: visa_id", "3"]], "?n=&v=&h=3"],
    ["a question whose one box is the box to follow", inQuestion("Alerts", `<div role="checkbox" aria-label="Follow the harbour office"><input type="checkbox" id="f"></div><input type="hidden" id="h" name="share" value="yes">`), {}, [["Alerts: share", "yes"]], "?h=yes"],
    ["a question of its form outside the dialog", `<form id="apply">${name}</form><script>addEventListener("DOMContentLoaded", () => {
  document.querySelector(".submit").setAttribute("form", "apply");
  document.querySelector(".submit").type = "button";
  document.body.insertAdjacentHTML("beforeend", '<div data-question><p>Partners</p><input type="hidden" form="apply" name="share" value="yes"></div>');
});</script>`, {}, [["Partners: share", "yes"]], "?n="],
  ] as const)("is sent with a hidden value in a question once it is named: %s", async (_, fields, answers, codes, search) => {
    const hidden = codes.map(([label, value]) => ({ label, kind: "choice", required: false, value, options: [value] }) as const);
    const read = await shownForm(fields, reads);
    expect([read.label, read.fields.filter(({ options }) => options?.length === 1)]).toEqual(["done", hidden]);
    const unnamed = await shownForm(fields, applies, { answers });
    expect([unnamed.label, unnamed.fields.filter(({ problem }) => problem !== undefined), unnamed.sent]).toEqual(["needs_answers", hidden.map((field) => ({ ...field, problem: "not_named" as const })), []]);
    expect(await shownForm(fields, applies, { answers: { ...answers, ...Object.fromEntries(codes) } })).toEqual({ label: "done", fields: [], sent: [search] });
  }, 90_000);

  test("gives a row that nobody sees no name in the answer while it is empty", async () => {
    expect(await shownForm(name + row("hidden", ""), applies, { answers: { Name: "Ada" } })).toEqual({ label: "done", fields: [], sent: ["?n=Ada&h="] });
  }, 60_000);

  test("names a value that an answer writes into a row that nobody sees, and is sent once the call names it", async () => {
    const fields = `<label>Country<input id="c" oninput="document.querySelector('#h').value = 'EU'"></label>${row("hidden", "")}`;
    const region = { label: "input_6", kind: "choice", required: false, value: "EU", options: ["EU"] } as const;
    const country = { label: "Country", kind: "text", required: false, value: "Norway" } as const;
    expect(await shownForm(fields, applies, { answers: { Country: "Norway" } })).toEqual({ label: "needs_answers", fields: [country, { ...region, problem: "not_named" }], sent: [] });
    expect(await shownForm(fields, applies, { answers: { Country: "Norway", input_6: "US" } })).toEqual({ label: "needs_answers", fields: [country, { ...region, problem: "unknown_option" }], sent: [] });
    expect(await shownForm(fields, applies, { answers: { Country: "Norway", input_6: "EU" } })).toEqual({ label: "done", fields: [], sent: ["?c=Norway&h=EU"] });
  }, 90_000);

  test.each([["name"], ["id"]])("names a key in a question without its value if only its %s says so", async (attribute) => {
    const seen = await shownForm(inQuestion("City", `<input><input type="hidden" ${attribute}="csrf_token" value="b7f2b7f2b7f2b7f2">`), reads);
    expect(seen.fields.at(-1)).toEqual({ label: "City: csrf_token", kind: "choice", required: false, value: "[redacted:name]", options: ["[redacted:name]"] });
  }, 60_000);

  test.each(["csrf", "_xsrf", "SAMLResponse", "answers[0][api_key]", "old_password"])("names the key %s in a question without its value", async (key) => {
    const seen = await shownForm(inQuestion("City", `<input><input type="hidden" name="${key}" value="&quot;b7f2&quot;">`), reads);
    expect([seen.label, seen.fields.at(-1)?.label, JSON.stringify(seen.fields).includes("b7f2"), seen.fields.at(-1)?.value?.includes("redacted")]).toEqual(["done", `City: ${key}`, false, true]);
  }, 60_000);

  const keyed = (id: string, value: string, more = "") => inQuestion("City", `<input id="c" oninput="${more}"><input type="hidden" id="${id}" name="${id}" value="${value}">`);
  const rekeyed = { label: "City: session_id", kind: "choice", required: false, value: "[redacted:name]", options: ["[redacted:name]"] } as const;

  test.each([["leaves out", {}], ["names", { "City: session_id": "[redacted:name]" }]])("is sent if its own answer changes a key that the call %s, and says so", async (_, named) => {
    const seen = await shownForm(keyed("session_id", "workshop-a", "document.querySelector('#session_id').value = 'workshop-b'"), applies, { answers: { City: "Oslo", ...named } });
    expect(seen).toEqual({ label: "done", fields: [rekeyed], sent: ["?c=Oslo&session_id=workshop-b"] });
  }, 60_000);

  test("is never sent if its site changes a key during the handover", async () => {
    const seen = await shownForm(keyed("session_id", "workshop-a"), applies, { answers: { City: "Oslo", "City: session_id": "[redacted:name]" } }, { handOver: (submit, targetId) => Effect.andThen(inPage(targetId, `document.querySelector("#session_id").value = "workshop-b"`), submit(late())) });
    expect(seen).toEqual({ label: "changed", fields: [], sent: [] });
  }, 60_000);

  const token = "form_token";
  const spoils = (script: string) => `<label>Name<input id="n" oninput="${script}"></label>`;

  test.each([
    ["is another one", keyed(token, "abcdefghij") + spoils(`document.querySelector('#${token}').value = 'jihgfedcba'`)],
    ["is a key no more", keyed(token, "abcdefghij") + spoils(`document.querySelector('#${token}').value = 'weekly'`)],
    ["is gone", keyed(token, "abcdefghij") + spoils(`document.querySelector('#${token}')?.remove()`)],
    ["is gone a moment", keyed(token, "abcdefghij") + spoils(`setTimeout(() => document.querySelector('#${token}')?.remove(), 800)`)],
    ["is empty", keyed(token, "abcdefghij") + spoils(`document.querySelector('#${token}').value = ''`)],
    ["comes anew", keyed(token, "") + spoils(`document.querySelector('#${token}').value = 'abcdefghij'`)],
  ])("is never sent if a key %s after the answer to another question", async (_, fields) => {
    for (const named of [{}, { [`City: ${token}`]: "[redacted:name]" }]) expect(await shownForm(fields, applies, { answers: { City: "Oslo", Name: "Ada", ...named } })).toEqual({ label: "changed", fields: [], sent: [] });
  }, 90_000);

  test("is sent with a hidden value that holds a key once it is named without the key", async () => {
    const fields = inQuestion("Source", `<input id="s"><input type="hidden" id="h" name="source" value="from=fair&token=abcdefghijklmnop">`);
    const field = { label: "Source: source", kind: "choice", required: false, value: "from=fair&token=[redacted:param]", options: ["from=fair&token=[redacted:param]"] } as const;
    expect((await shownForm(fields, reads)).fields.at(-1)).toEqual(field);
    expect((await shownForm(fields, applies, { answers: {} })).fields.at(-1)).toEqual({ ...field, problem: "not_named" });
    expect(await shownForm(fields, applies, { answers: { [field.label]: field.value } })).toEqual({ label: "done", fields: [], sent: ["?s=&h=from=fair&token=abcdefghijklmnop"] });
  }, 90_000);

  test("asks for another answer if a hidden value is named with another one", async () => {
    const seen = await shownForm(inQuestion("Salary", `<input id="s"><input type="hidden" name="currency" value="EUR">`), applies, { answers: { "Salary: currency": "USD" } });
    expect(seen).toEqual({ label: "needs_answers", fields: [{ label: "Salary", kind: "text", required: false }, { label: "Salary: currency", kind: "choice", required: false, value: "EUR", options: ["EUR"], problem: "unknown_option" }], sent: [] });
  }, 60_000);

  test.each([
    ["Kolleg*innen", "done"],
    ["Bewerber*in", "done"],
    ["Kolleg*innen*", "needs_answers"],
  ])("left without an answer to %s ends as %s", async (label, end) => {
    const seen = await shownForm(`${name}<label>${label}<input id="k"></label>`, applies, { answers: { Name: "Ada" } });
    expect([seen.label, seen.sent, seen.fields.at(-1)?.problem]).toEqual(end === "done" ? ["done", ["?n=Ada&k="], undefined] : [end, [], "missing"]);
  }, 60_000);

  test("is sent with each kind of answer", async () => {
    const note = `<label>Note<textarea id="note">Old</textarea></label><label>Site<input id="site" value="https://old.example"></label>`;
    const seen = await shownForm(english + days + note, applies, { answers: { "How well do you speak English?": "well", "Which days suit you?": "Friday\nMonday", Note: "One\nTwo", Site: "" } });
    expect(seen).toEqual({ label: "done", fields: [], sent: ["?b=b&Monday=Monday&Friday=Friday&note=One\nTwo&site="] });
  }, 60_000);

  const following = (select: string): Press => ({ ...applies, form: { dialogs: [{ ...dialog, uncheck: { select, unless: "follow" } }] } });

  test.each([
    ["nobody sees", applies, `<div role="checkbox" aria-label="Follow the harbour office" style="display:none"><input type="checkbox" id="f" checked></div>`],
    ["is no field", following("#f"), `${name}<span id="f">&#9745; Follow the harbour office</span>`],
    ["is no field, and nobody sees it", following("#f"), `${name}<span id="f" style="display:none">Follow the harbour office</span>`],
  ])("is never sent if its box to follow %s", async (_, press, fields) => {
    expect(await shownForm(fields, press, { answers: {} })).toEqual({ label: "changed", fields: [], sent: [] });
  }, 60_000);

  const entries = (...values: ReadonlyArray<string>) => `<select id="l" onchange="this.value = ''">${values.map((value) => `<option value="${value}">${value === "" ? "Choose" : value}</option>`).join("")}</select>`;

  test.each([
    ["keeps another text than was typed", `<label>Name<input id="n" oninput="this.value = this.value.slice(0, 3)"></label>`, { Name: "Ada Brook" }, { label: "Name", kind: "text", required: false, value: "Ada", problem: "not_named" }],
    ["keeps no text", `<label>Name<input id="n" onchange="this.value = ''"></label>`, { Name: "Ada" }, { label: "Name", kind: "text", required: false, problem: "missing" }],
    ["takes a choice back", `<label>Level${entries("", "One")}</label>`, { Level: "One" }, { label: "Level", kind: "choice", required: false, value: "Choose", options: ["Choose", "One"], problem: "not_named" }],
  ] as const)("asks for another answer if it %s", async (_, fields, sent, field) => {
    expect(await shownForm(fields, applies, { answers: sent })).toEqual({ label: "needs_answers", fields: [field as FormField], sent: [] });
  }, 60_000);

  const postcode = `<label>Postcode<input id="p" oninput="this.value = this.value.toUpperCase().replace(' ', '')"></label>`;

  const places = (writes: string) => `<label>City<input id="c" role="combobox" aria-autocomplete="list" aria-controls="places" oninput="document.querySelector('#places').hidden = false"></label><ul id="places" role="listbox" hidden onclick="this.hidden = true; document.querySelector('#c').value = '${writes}'"><li role="option">Oslo, Norway</li><li role="option">Oslo, Minnesota</li></ul>`;

  test("is sent with a place that the page writes shorter than its entry, and names it", async () => {
    expect(await shownForm(places("Oslo"), applies, { answers: { City: "Oslo, Norway" } })).toEqual({ label: "done", fields: [{ label: "City", kind: "suggestion", required: false, value: "Oslo" }], sent: ["?c=Oslo"] });
  }, 60_000);

  test("is sent with another entry of a list that moves its field under the mouse and fades it", async () => {
    const list = `<ul id="places" role="listbox" hidden onclick="this.hidden = true; document.querySelector('#shown').textContent = event.target.textContent; document.querySelector('#c').value = ''; document.querySelector('#c').style.opacity = 0; document.querySelector('#code').value = 'no'"><li role="option">Germany</li><li role="option">Norway</li></ul>`;
    const country = inQuestion("Country", `${list}<div><div id="shown">Germany</div><div><input id="c" role="combobox" aria-autocomplete="list" aria-controls="places" aria-label="Country" onmousedown="document.querySelector('#places').hidden = false"></div></div><input type="hidden" id="code" name="country" value="de">`);
    expect(await shownForm(country, applies, { answers: { Country: "Norway" } })).toEqual({ label: "done", fields: [{ label: "Country: country", kind: "choice", required: false, value: "no", options: ["no"] }], sent: ["?c=&code=no"] });
  }, 60_000);

  const coded = (writes: string, more = "") => inQuestion("City", `<input id="c" role="combobox" aria-autocomplete="list" aria-label="City" oninput="document.querySelector('#places').hidden = false"><ul id="places" role="listbox" hidden onclick="this.hidden = true; document.querySelector('#c').value = 'Oslo'; ${writes}"><li role="option">Oslo</li></ul><input type="hidden" id="code" name="city">`) + more;
  const writes = (code: number) => `document.querySelector('#code').value = '${code}'`;
  const filling = (oninput: string) => name.replace("<input", `<input oninput="${oninput}"`);
  const city = { City: "Oslo" };

  test.each([
    ["at once", coded(writes(7)), city, "?c=Oslo&code=7"],
    ["with a reply after 300 ms", coded(`fetch('/check').then(() => { ${writes(7)} })`), city, "?c=Oslo&code=7"],
    ["in the place of another one", coded(writes(7)).replace(`id="code"`, `id="code" value="5"`), city, "?c=Oslo&code=7"],
    ["into a field that it adds", coded(`document.querySelector('#c').insertAdjacentHTML('afterend', '<input type=hidden id=code value=7>')`).replace(`<input type="hidden" id="code" name="city">`, ""), city, "?c=Oslo&code=7"],
    ["beside another question", coded(writes(7), name), { ...city, Name: "Ada" }, "?c=Oslo&code=7&n=Ada"],
  ])("is sent with a hidden code that its own answer writes %s", async (_, fields, sent, search) => {
    const label = fields.includes(`name="city"`) ? "City: city" : "City: code";
    expect(await shownForm(fields, applies, { answers: sent }, { routes: { "/check": after(300, () => ({ body: "" })) } })).toEqual({ label: "done", fields: [{ label, kind: "choice", required: false, value: "7", options: ["7"] }], sent: [search] });
  }, 60_000);

  test("leaves out a hidden code that its own answer writes while another answer is missing", async () => {
    const seen = await shownForm(coded(writes(7), `<label>Email *<input id="e"></label>`), applies, { answers: city });
    expect([seen.label, seen.fields.map(({ label, problem }) => [label, problem]), seen.sent]).toEqual(["needs_answers", [["City", undefined], ["Email", "missing"]], []]);
  }, 60_000);

  test("is never sent with a hidden code that was there before its answer and stays", async () => {
    const seen = await shownForm(coded("").replace(`id="code"`, `id="code" value="5"`), applies, { answers: city });
    expect([seen.label, seen.fields.at(-1), seen.sent]).toEqual(["needs_answers", { label: "City: city", kind: "choice", required: false, value: "5", options: ["5"], problem: "not_named" }, []]);
  }, 60_000);

  test.each([
    ["changes with the answer to another question", coded(writes(7), filling(writes(9))), { ...city, Name: "Ada" }, ""],
    ["changes again during the handover", coded(writes(7)), city, writes(9)],
    ["changes 700 ms after its answer", coded(`setTimeout(() => { ${writes(7)} }, 700)`), city, ""],
  ])("is never sent if its hidden code %s", async (_, fields, sent, script) => {
    expect(await shownForm(fields, applies, { answers: sent }, { handOver: (submit, targetId) => Effect.andThen(inPage(targetId, script), submit(late())) })).toEqual({ label: "changed", fields: [], sent: [] });
  }, 60_000);

  test.each([
    ["ends inside a word of its entry", places("Osl"), { City: "Oslo, Norway" }, { label: "City", kind: "suggestion", required: false, value: "Osl", problem: "not_named" }],
    ["has another number", `<label>Area<input id="a" onchange="this.value = this.value.normalize('NFKC')"></label>`, { Area: "10\u00B2" }, { label: "Area", kind: "text", required: false, value: "102", problem: "not_named" }],
  ] as const)("asks for another answer if what the page writes %s", async (_, fields, sent, field) => {
    expect(await shownForm(fields, applies, { answers: sent })).toEqual({ label: "needs_answers", fields: [field as FormField], sent: [] });
  }, 60_000);

  test("is sent with an answer that the page writes in its own way, and names that one alone", async () => {
    expect(await shownForm(name + postcode, applies, { answers: { Name: "Ada", Postcode: "sw1a 1aa" } })).toEqual({ label: "done", fields: [{ label: "Postcode", kind: "text", required: false, value: "SW1A1AA" }], sent: ["?n=Ada&p=SW1A1AA"] });
  }, 60_000);

  test("asks for a value that the page fills in because of another answer", async () => {
    const country = `<label>Country<input id="c"></label>`;
    expect(await shownForm(name.replace("<input", `<input oninput="document.querySelector('#c').value = 'Skerry Isles'"`) + country, applies, { answers: { Name: "Ada" } })).toEqual({
      label: "needs_answers",
      fields: [{ label: "Name", kind: "text", required: false, value: "Ada" }, { label: "Country", kind: "text", required: false, value: "Skerry Isles", problem: "not_named" }],
      sent: [],
    });
  }, 60_000);

  test.each([
    ["is cut to nothing", "position:absolute;width:1px;height:1px;clip:rect(0,0,0,0)"],
    ["lies outside the window", "position:absolute;left:-999em"],
  ])("is sent with a choice whose field %s", async (_, style) => {
    const choice = `<fieldset><legend>May you work here?</legend>${["Yes", "No"].map((text) => `<input type="radio" name="w" id="${text}" value="${text}" style="${style}"><label for="${text}">${text}</label>`).join("")}</fieldset>`;
    expect(await shownForm(choice, applies, { answers: { "May you work here?": "No" } })).toEqual({ label: "done", fields: [], sent: ["?No=No"] });
  }, 60_000);

  const said = (attributes: string, tag = "p") => [`${name}<${tag} id="said" ${attributes}></${tag}>`, `document.querySelector("#said").textContent = "Saved 7 s ago"`] as const;

  test.each([
    ["a status", "done", ...said(`role="status"`)],
    ["a timer", "done", ...said(`role="timer"`)],
    ["a polite message", "done", ...said(`aria-live="polite"`)],
    ["a time", "done", ...said("", "time")],
    ["an output", "done", ...said("", "output")],
    ["an alert", "changed", ...said(`role="alert"`)],
    ["a text without a mark", "changed", ...said("")],
    ["an alert inside a status", "changed", `${name}<div role="status"><p id="said" role="alert"></p></div>`, said("")[1]],
    ["a text inside a part of its own", "changed", `${name}<own-card></own-card>${own("own-card", "<own-firm></own-firm>")}${own("own-firm", "<p>Harbour Office</p>")}`, `document.querySelector("own-card").shadowRoot.querySelector("own-firm").shadowRoot.querySelector("p").textContent = "Lamp Factory"`],
  ] as const)("with %s that changes during the handover ends as %s", async (_, label, fields, script) => {
    const seen = await shownForm(fields, applies, { answers: { Name: "Ada" } }, { handOver: (submit, targetId) => Effect.andThen(inPage(targetId, script), submit(late())) });
    expect(seen).toEqual({ label, fields: [], sent: label === "done" ? ["?n=Ada"] : [] });
  }, 60_000);

  test.each([
    ["another case", "https://go.example/AbC", "https://go.example/abc", "https://go.example/abc"],
    ["more spaces", "Ada  Brook", "Ada Brook", "Ada Brook"],
    ["spaces around it alone", " Ada ", "Ada", " Ada "],
  ])("is sent with the exact answer if what stands there has %s", async (_, value, answer, sent) => {
    expect(await shownForm(`<label>Name<input id="n" value="${value}"></label>`, applies, { answers: { Name: answer } })).toEqual({ label: "done", fields: [], sent: [`?n=${sent}`] });
  }, 60_000);

  test("is never sent if a call answers one question twice", async () => {
    expect(await shownForm(`<label>Salary<input id="s"></label>`, applies, { answers: { Salary: "30000", "salary ": "60000" } })).toEqual({
      label: "needs_answers",
      fields: [{ label: "Salary", kind: "text", required: false, value: "30000" }, { label: "salary ", kind: "text", required: false, problem: "unknown_field" }],
      sent: [],
    });
  }, 60_000);

  test.each([["the box shows", ""], ["only the label shows", ` style="opacity:0;width:0;height:0;margin:0"`], ["the box lies under its label", ` style="position:absolute;clip-path:inset(50%)"`]])("is sent with a box whose label holds a link, if %s", async (_, style) => {
    const terms = `<label><input type="checkbox" id="c" value="yes" required${style}> I agree to the <a href="/terms">terms of the harbour office</a> today</label>`;
    expect(await shownForm(terms, applies, { answers: { "I agree to the terms of the harbour office today": "yes" } })).toEqual({ label: "done", fields: [], sent: ["?c=yes"] });
  }, 60_000);

  const steps = (more = "", first = name) =>
    `<style>dialog:has(#two[hidden]) .submit { display: none }</style><div id="one">${first}</div><div id="two" hidden><label>Level<select id="l"><option value="1">One</option></select></label></div><footer><button class="next" onclick="document.querySelector('#one').hidden = true; document.querySelector('#two').hidden = false; this.remove(); ${more}">Next</button></footer>`;

  test("is sent with an option whose label holds a field", async () => {
    const source = `<fieldset><legend>Source</legend>${["Fair", "Other"].map((text) => `<label style="display:block"><input type="radio" name="source" id="${text}" value="yes" style="position:absolute;width:1px;height:1px;clip:rect(0,0,0,0)">${text}${text === "Fair" ? "" : ` <input id="which" aria-label="Which one" style="width:90%">`}</label>`).join("")}</fieldset>`;
    expect(await shownForm(source, applies, { answers: { Source: "Other" } })).toEqual({ label: "done", fields: [], sent: ["?Other=yes&which="] });
  }, 60_000);

  test.each([
    ["a label", name, "?n=Ada&l=1"],
    ["a paragraph", inQuestion("Name", `<input id="n">`), "?n=Ada&l=1"],
    ["a paragraph beside a field hidden before", inQuestion("Name", `<div hidden><input id="why" aria-label="Why"></div><input id="n">`), "?why=&n=Ada&l=1"],
  ])("is sent with the answers of a step that it hides, named by %s", async (_, first, sent) => {
    expect(await shownForm(steps("", first), applies, { answers: { Name: "Ada", Level: "One" } })).toEqual({ label: "done", fields: [], sent: [sent] });
  }, 60_000);

  test("is never sent if it changes an answer of a step that it hides", async () => {
    expect(await shownForm(steps("document.querySelector('#n').value = 'Bo'"), applies, { answers: { Name: "Ada", Level: "One" } })).toEqual({ label: "changed", fields: [], sent: [] });
  }, 60_000);

  test.each([["keeps", "done", "", ["?c=Oslo&code=7&l=1"]], ["changes", "changed", writes(9), []]])("that %s the hidden code of a step that it hides ends as %s", async (_, label, more, sent) => {
    const seen = await shownForm(steps(more, coded(writes(7))), applies, { answers: { ...city, Level: "One" } });
    expect([seen.label, seen.sent]).toEqual([label, sent]);
  }, 60_000);

  test("names the value of a row that nobody sees once, at its last step", async () => {
    const seen = await shownForm(steps("", name + row("hidden")), applies, { answers: { Name: "Ada", Level: "One" } });
    expect([seen.label, seen.fields.map(({ label, problem }) => [label, problem]), seen.sent]).toEqual(["needs_answers", [["Name", undefined], ["Level", undefined], ["input_6", "not_named"]], []]);
  }, 60_000);

  const leaves = "document.querySelector('#one').remove()";

  const adds = (value: string) => `document.querySelector('#two').insertAdjacentHTML('beforeend', '<div data-question hidden><input type=hidden name=input_6 value=${value}></div>')`;

  const named = (label: string, value: string) => ({ label, kind: "choice", required: false, value, options: [value] }) as const;

  const two = { Name: "Ada", Level: "One" };

  test.each([
    ["with room around it", leaves, `style="padding:10px"`, [["input_6", "careers"]]],
    ["that nobody sees", leaves, "hidden", [["input_6", "careers"]]],
    ["with the name of one in the next step", `${leaves}; ${adds("harbour")}`, "hidden", [["input_6", "careers"], ["input_6 2", "harbour"]]],
    ["with the name of an empty one in the next step", `${leaves}; ${adds("")}`, "hidden", [["input_6", "careers"]]],
  ] as const)("names the value of a row in a step that its page takes away, and is sent once the call names it: %s", async (_, more, attributes, codes) => {
    const fields = steps(more, name + row(attributes));
    const hidden = codes.map(([label, value]) => named(label, value));
    const read = await shownForm(fields, reads);
    expect([read.label, read.fields.slice(2)]).toEqual(["done", hidden]);
    const unnamed = await shownForm(fields, applies, { answers: two });
    expect([unnamed.label, unnamed.fields.slice(2), unnamed.sent]).toEqual(["needs_answers", hidden.map((field) => ({ ...field, problem: "not_named" as const })), []]);
    const wrong = await shownForm(fields, applies, { answers: { ...two, ...Object.fromEntries(codes), input_6: "seaside" } });
    expect([wrong.label, wrong.fields.slice(2), wrong.sent]).toEqual(["needs_answers", hidden.map((field, index) => (index === 0 ? { ...field, problem: "unknown_option" as const } : field)), []]);
    expect(await shownForm(fields, applies, { answers: { ...two, ...Object.fromEntries(codes) } })).toMatchObject({ label: "done", fields: [] });
  }, 120_000);

  test("names a value of its last step although a step that its page took away named the same one", async () => {
    const fields = steps(`${leaves}; ${adds("careers")}`, inQuestion("Name", `<input id="n"><input type="hidden" name="input_6" value="careers">`));
    const seen = await shownForm(fields, applies, { answers: { ...two, "Name: input_6": "careers" } });
    expect([seen.label, seen.fields.slice(1), seen.sent]).toEqual(["needs_answers", [named("Name: input_6", "careers"), expect.objectContaining({ label: "Level" }), { ...named("input_6", "careers"), problem: "not_named" }], []]);
  }, 60_000);

  test("names a key in a step that its page takes away without its value", async () => {
    const seen = await shownForm(steps(leaves, `${name}<div data-question hidden><input type="hidden" name="csrf_token" value="b7f2b7f2b7f2b7f2"></div>`), reads);
    expect(seen.fields.slice(2)).toEqual([named("csrf_token", "[redacted:name]")]);
  }, 60_000);

  test.each([["another value", "harbour", [named("input_6", "harbour")]], ["no value", "", []]])("gives the row of an earlier step as it stands at the end: %s", async (_, value, hidden) => {
    const seen = await shownForm(steps(`document.querySelector('#h').value = '${value}'`, name + row("hidden")), reads);
    expect([seen.label, seen.fields.slice(2)]).toEqual(["done", hidden]);
  }, 60_000);

  test("is sent while its page draws a hidden field again and again", async () => {
    const draws = `<script>setInterval(() => { const field = document.querySelector("#h"); field.replaceWith(field.cloneNode()); }, 20)</script>`;
    expect(await shownForm(name + row("hidden") + draws, applies, { answers: { Name: "Ada", input_6: "careers" } })).toEqual({ label: "done", fields: [], sent: ["?n=Ada&h=careers"] });
  }, 60_000);

  test("is never sent if two buttons submit it", async () => {
    expect(await shownForm(`<label>Name<input id="n"></label><footer><button class="submit">Submit application</button></footer>`, applies, { answers: { Name: "Ada" } })).toEqual({ label: "several", fields: [], sent: [] });
  }, 60_000);

  const more = `document.querySelector('footer').insertAdjacentHTML('beforebegin', '<label>More<input></label>')`;

  const asking = (method: string, wait = 0) => `<label>Name<input id="n" onchange="setTimeout(() => fetch('/check', { method: '${method}' }).then(() => ${more}), ${wait})"></label>`;

  const checks = { "/check": after(1_500, () => ({ body: "" })) };

  test("is never sent if it asks its site 700 ms after the last answer", async () => {
    expect(await shownForm(asking("GET", 700), applies, { answers: { Name: "Ada" } }, { routes: checks })).toEqual({ label: "changed", fields: [], sent: [] });
  }, 60_000);

  test("is sent beside a clock that no mark names, if it stands still during the handover", async () => {
    const clock = `<p id="clock">600</p><script>const ticks = setInterval(() => { const clock = document.querySelector("#clock"); clock.textContent = String(Number(clock.textContent) - 1); }, 700);</script>`;
    expect(await shownForm(name + clock, applies, { answers: { Name: "Ada" } }, { handOver: (submit, targetId) => Effect.andThen(inPage(targetId, `clearInterval(ticks)`), submit(late())) })).toEqual({ label: "done", fields: [], sent: ["?n=Ada"] });
  }, 60_000);

  test.each([
    ["asks more", "changed", `.then(() => ${more})`],
    ["stays as it was", "done", ""],
  ])("waits for a reply that it asks for during the handover, and %s: %s", async (_, label, then) => {
    const seen = await shownForm(name, applies, { answers: { Name: "Ada" } }, { routes: checks, handOver: (submit, targetId) => Effect.andThen(inPage(targetId, `fetch('/check').finally(() => document.querySelector("#busy").remove())${then}; document.querySelector("dialog").insertAdjacentHTML("beforeend", "<p id='busy'>Checking</p>")`), submit(late())) });
    expect(seen).toEqual({ label, fields: [], sent: label === "done" ? ["?n=Ada"] : [] });
  }, 60_000);

  test("is sent if it tells its site each time the mouse moves", async () => {
    const script = `<script>addEventListener("mousemove", () => fetch("/moved", { method: "POST" }));</script>`;
    expect(await shownForm(name + script, applies, { answers: { Name: "Ada" } }, { routes: { "/moved": () => ({ body: "" }) }, handOver: (submit) => submit(Date.now() + 10_000) })).toEqual({ label: "done", fields: [], sent: ["?n=Ada"] });
  }, 60_000);

  test("is never sent if it asks its site once the mouse is over its button, and asks more after the reply", async () => {
    const script = `<script>addEventListener("DOMContentLoaded", () => document.querySelector(".submit").addEventListener("mousemove", () => fetch("/check").then(() => ${more}), { once: true }));</script>`;
    expect(await shownForm(name + script, applies, { answers: { Name: "Ada" } }, { routes: checks })).toEqual({ label: "changed", fields: [], sent: [] });
  }, 60_000);

  test("is never sent if it asks more 800 ms after a reply that came during the handover", async () => {
    const asked = `fetch("/check").then(() => setTimeout(() => ${more}, 800))`;
    const seen = await shownForm(name, applies, { answers: { Name: "Ada" } }, { routes: { "/check": () => ({ body: "" }) }, handOver: (submit, targetId) => Effect.andThen(Effect.andThen(inPage(targetId, asked), Effect.sleep(100)), submit(late())) });
    expect(seen).toEqual({ label: "changed", fields: [], sent: [] });
  }, 60_000);

  test("is never sent while it asks an address that its site holds open since before the form", async () => {
    const script = `<script>const ask = (text) => fetch("/ask", { method: "POST", body: text }); ask(""); addEventListener("DOMContentLoaded", () => document.querySelector("#n").addEventListener("change", () => ask("check").then(() => ${more})));</script>`;
    let asked = 0;
    const ask = () => after((asked += 1) === 1 ? 6_000 : 1_500, () => ({ body: "" }))();
    expect(await shownForm(name + script, { ...applies, needed: ["/content"] }, { answers: { Name: "Ada" } }, { routes: { "/ask": ask } })).toEqual({ label: "changed", fields: [], sent: [] });
  }, 60_000);

  test("is never sent if the time of its handover ends before such a reply", async () => {
    const seen = await shownForm(name, applies, { answers: { Name: "Ada" } }, { routes: { "/check": after(6_000, () => ({ body: "" })) }, handOver: (submit, targetId) => Effect.andThen(inPage(targetId, "fetch('/check')"), Effect.suspend(() => submit(Date.now() + 2_000))) });
    expect(seen).toEqual({ label: "late", fields: [], sent: [] });
  }, 60_000);

  test("gives a question that it asks once its last button comes into view", async () => {
    const script = `<script>addEventListener("DOMContentLoaded", () => new IntersectionObserver(([{ isIntersecting }], own) => isIntersecting && (own.disconnect(), fetch("/check").then(() => ${more}))).observe(document.querySelector("#end")));</script>`;
    const seen = await shownForm(`${name}<div style="height:3000px">Text</div><div id="end" style="height:10px"></div>${script}`, reads, {}, { routes: checks });
    expect(seen).toEqual({ label: "done", fields: ["Name", "More"].map((label) => ({ label, kind: "text", required: false })), sent: [] });
  }, 60_000);

  test("is never sent if a short check ends between two looks and asks more later", async () => {
    const script = `<script>addEventListener("DOMContentLoaded", () => document.querySelector("#n").addEventListener("change", () => setTimeout(() => fetch("/check").then(() => setTimeout(() => ${more}, 700)), 500)));</script>`;
    expect(await shownForm(name + script, applies, { answers: { Name: "Ada" } }, { routes: { "/check": () => ({ body: "" }) } })).toEqual({ label: "changed", fields: [], sent: [] });
  }, 60_000);

  test.each([0, 300])("is sent beside a change that its site holds open since before the form and renews after %d ms", async (pause) => {
    const poll = `<script>let asked = 0; const poll = () => fetch("/poll", { method: "POST", body: "poll " + (asked += 1) }).then(() => ${pause === 0 ? "poll()" : `setTimeout(poll, ${pause})`}); poll();</script>`;
    expect(await shownForm(name + poll, { ...applies, needed: ["/content"] }, { answers: { Name: "Ada" } }, { routes: { "/poll": after(2_000, () => ({ body: "" })) } })).toEqual({ label: "done", fields: [], sent: ["?n=Ada"] });
  }, 60_000);

  test.each([
    ["done if the site shows the proof", "done", { select: "#state span", text: ["Applied"] }],
    ["unknown if it does not", "ReplyLost", { select: "#state span", text: ["Archived"] }],
  ] as const)("that the browser itself posts is sent once, and its outcome is %s", async (_, label, shows) => {
    const isThere = Schema.is(Schema.Struct({ result: Schema.Struct({ value: Schema.Literal(true) }) }));
    let releases = 0;
    const chrome = (same: Generation): Generation => ({
      ...same,
      call: (method, params, sessionId, within) => {
        const sent = same.call(method, params, sessionId, within);
        const isReleased = method === "Input.dispatchMouseEvent" && params !== undefined && "type" in params && params.type === "mouseReleased";
        const asked = Effect.option(same.call("Runtime.evaluate", { expression: `location.pathname === "/sent" && document.readyState === "complete"` }, sessionId));
        return isReleased && (releases += 1) === 3 ? Effect.tap(sent, () => Effect.orDie(waitFor("the answer of the site", asked, Option.exists(isThere)))) : sent;
      },
    });
    expect(await shownForm(name, applies, { answers: { Name: "Ada" } }, { chrome, isPosted: true, shows })).toEqual({ label, fields: [], sent: [""] });
  }, 60_000);

  test.each([
    ["for longer than 15 seconds", "unread", "GET", 17_500, applies],
    ["with a change that its format does not name", "changed", "POST", 1_500, { ...applies, needed: ["/content"] }],
  ] as const)("is never sent while it still asks its site %s", async (_, label, method, wait, press) => {
    expect(await shownForm(asking(method), press, { answers: { Name: "Ada" } }, { routes: { "/check": after(wait, () => ({ body: "" })) } })).toEqual({ label, fields: [], sent: [] });
  }, 60_000);

  test.each([
    ["it is filled", "Input.insertText", applies],
    ["its draft is discarded", "Input.dispatchKeyEvent", reads],
  ])("says that a draft may be left if its tab is closed while %s", async (_, closing, press) => {
    let tab: unknown;
    const chrome = (same: Generation): Generation => ({
      ...same,
      call: (method, params, sessionId, within) => {
        const sent = same.call(method, params, sessionId, within);
        if (method === "Target.createTarget") return Effect.tap(sent, (created) => Effect.sync(() => void (tab = created)));
        return method === closing ? Effect.andThen(Effect.ignore(same.call("Target.closeTarget", tab as object)), sent) : sent;
      },
    });
    expect(await shownForm(name, press, { answers: { Name: "Ada" } }, { chrome })).toEqual({ label: "draft", fields: [], sent: [] });
  }, 60_000);
});

test("what was typed into a form stays in no file of the profile", async () => {
  const filesIn = (directory: string) => readdirSync(directory, { recursive: true, withFileTypes: true }).flatMap((entry) => (entry.isFile() ? [path.join(entry.parentPath, entry.name)] : []));
  const typed = "Quarrystone";
  const seen = await run(
    Effect.gen(function* () {
      const directory = yield* data;
      const label = yield* Effect.scoped(
        Effect.gen(function* () {
          const own = yield* started(directory);
          yield* blank(own);
          const { pressing } = yield* forming("steps=contact,review", { press: applies, chrome: () => own, visit: { answers: { ...given, "First name": typed } } });
          const exit = yield* Effect.exit(pressing);
          yield* Effect.sleep(Duration.seconds(3));
          return labelled(exit);
        }),
      );
      const holding = filesIn(directory).filter((file) => [Buffer.from(typed), Buffer.from(typed, "utf16le")].some((text) => readFileSync(file).includes(text)));
      return [label, holding.map((file) => path.basename(file))];
    }),
  );
  expect(seen).toEqual(["done", []]);
}, 90_000);
