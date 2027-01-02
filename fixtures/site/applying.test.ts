import { afterEach, beforeEach, expect, test } from "bun:test";
import { startSite } from "./harness.ts";

let fixture: Awaited<ReturnType<typeof startSite>>;

beforeEach(async () => {
  fixture = await startSite();
});

afterEach(async () => {
  await fixture.close();
});

const planner = "/applying/jobs/4100000001";
const welder = "/applying/jobs/4100000002";

const withoutReply = (path: string) => fetch(`${fixture.site.transportOrigin}${path}`, { method: "POST", body: "{}" }).then(({ status }) => status, () => "no reply");

const visit = (path: string) => fetch(`${fixture.site.origin}${path}`);

const post = (path: string, body: unknown = {}) => fetch(`${fixture.site.origin}${path}`, { method: "POST", body: JSON.stringify(body) });

const applied = () => fixture.run(fixture.site.applied);

const partsOf = async (path: string) => {
  const parts: Record<string, string> = {};
  const into = (name: string) => ({ text: ({ text }: { readonly text: string }) => void (parts[name] = `${parts[name] ?? ""}${text}`) });
  await new HTMLRewriter()
    .on("html", { element: (element) => void (parts["lang"] = element.getAttribute("lang") ?? "") })
    .on("#open", { element: (element) => void (parts["control"] = `${element.tagName} ${element.getAttribute("href") ?? ""}`.trim()) })
    .on("#open", into("opens"))
    .on("#state span", into("state"))
    .on("#applying", into("form"))
    .on("main li h3 a", { text: ({ text }) => void (text !== "" && (parts["rows"] = `${parts["rows"] ?? ""}${text}|`)) })
    .on("main li button", { element: (element) => void (parts["menus"] = `${parts["menus"] ?? ""}${element.getAttribute("data-name")}${element.hasAttribute("style") ? " without a size" : ""}|`) })
    .transform(await visit(path))
    .text();
  return parts;
};

interface Form {
  readonly steps: ReadonlyArray<{ readonly title: string; readonly questions: ReadonlyArray<{ readonly label: string; readonly kind: string; readonly isRequired?: boolean; readonly isOutside?: boolean; readonly value?: string }> }>;
}

const stepsAt = async (query: string) => (JSON.parse((await partsOf(`${planner}?${query}`))["form"] ?? "") as Form).steps;

test("a job opens its form with a button, with a link into its own address, or leads to another site", async () => {
  const forms = await Promise.all(["", "?form=shadow", "?form=away"].map((query) => partsOf(`${planner}${query}`)));
  expect(forms.map(({ control, opens }) => [control, opens])).toEqual([["button", "Easy Apply"], [`a ${planner}/apply`, "Easy Apply"], [`a ${fixture.site.secondOrigin}/reading/arrived`, "Easy Apply"]]);
});

test("a job added to the running site has its form, takes an application, and stands in the tracker", async () => {
  await fixture.run(fixture.site.add({ kind: "job", id: "4100000031", company: "mosslight-ferries", name: "Deck Hand", headline: "Mosslight Ferries, Port Hollin", lines: ["You tie knots."] }));
  expect((await partsOf("/applying/jobs/4100000031"))["opens"]).toBe("Easy Apply");
  await post("/applying/jobs/4100000031/applications", { "First name": "Ada" });
  expect((await applied()).applications).toEqual([{ job: "4100000031", answers: { "First name": "Ada" } }]);
  expect((await partsOf("/applying/tracker"))["rows"]).toContain("Deck Hand");
});

test("the page says its language and has the words of it", async () => {
  const pages = await Promise.all(["en", "en-US", "de"].map((lang) => partsOf(`${planner}?lang=${lang}`)));
  expect(pages.map(({ lang, opens }) => [lang, opens])).toEqual([["en", "Easy Apply"], ["en-US", "Easy Apply"], ["de", "Einfach bewerben"]]);
});

test("the address names the steps, and two answered fields stand outside every question", async () => {
  const [contact, file, unnamed, last] = await stepsAt("steps=contact,file,unnamed,review");
  expect(contact?.questions.filter(({ isOutside }) => isOutside).map(({ label, value }) => [label, value])).toEqual([["Phone country code", "Skerry Isles (+999)"], ["Email address", "ada@example.com"]]);
  expect(contact?.questions.filter(({ isRequired, value }) => isRequired && value === undefined).map(({ label }) => label)).toEqual(["Mobile phone number"]);
  expect(file?.questions).toMatchObject([{ kind: "file", isRequired: true }]);
  expect(unnamed?.questions).toMatchObject([{ label: "", isRequired: true }]);
  expect(last).toMatchObject({ title: "Review your application", questions: [{ kind: "checkbox", value: "yes" }] });
  expect((await stepsAt("")).map(({ title }) => title)).toEqual(["Contact info", "Additional Questions", "Review your application"]);
});

test("an application is kept with its answers, and the job says so on the next visit", async () => {
  expect((await partsOf(planner))["state"]).toBeUndefined();
  expect((await post(`${planner}/applications`, { Resume: "ada.pdf" })).status).toBe(200);
  const [own, other] = await Promise.all([planner, welder].map(partsOf));
  expect([(await applied()).applications, own?.["state"], own?.["control"], other?.["state"]]).toEqual([[{ job: "4100000001", answers: { Resume: "ada.pdf" } }], "Applied", undefined, undefined]);
});

test("a refused application is gone, and one that ends in a failure is there", async () => {
  const statuses = [await post(`${planner}/applications?answers=refused`), await post(`${welder}/applications?answers=broken`), await post(`${planner}/applications`, ["no answers"])].map(({ status }) => status);
  expect([statuses, (await applied()).applications.map(({ job }) => job)]).toEqual([[422, 500, 400], ["4100000002"]]);
});

test.each(["before", "after"] as const)("an application that is held %s it is kept goes on once a test lets it", async (side) => {
  const hold = await fixture.run(fixture.site.stall(`application-${side}`));
  const answer = post(`${planner}/applications?holds=${side}`);
  await fixture.run(hold.reached);
  const during = (await applied()).applications.length;
  await fixture.run(hold.release);
  expect([during, (await answer).status, (await applied()).applications.length]).toEqual([side === "after" ? 1 : 0, 200, 1]);
});

test("an application can be answered without being kept, or kept without a reply", async () => {
  const answers = [(await post(`${planner}/applications?answers=ignored`)).status, await withoutReply(`${welder}/applications?answers=lost`), await withoutReply(`${welder}/archived?answers=lost`)];
  const { applications, archived } = await applied();
  expect([answers, applications.map(({ job }) => job), archived]).toEqual([[200, "no reply", "no reply"], ["4100000002"], ["4100000002"]]);
});

test("a page whose reply gets lost is only where a reply can get lost", async () => {
  const pages = await Promise.all([fixture.site.origin, fixture.site.transportOrigin].flatMap((origin) => [`${planner}?answers=lost`, "/applying/tracker?answers=lost"].map((path) => fetch(`${origin}${path}`))));
  expect(pages.map(({ status }) => status)).toEqual([404, 404, 200, 200]);
});

test("archiving follows the address as an application does", async () => {
  const statuses = [await post(`${planner}/archived?answers=ignored`), await post(`${planner}/archived?answers=refused`), await post(`${welder}/archived?answers=broken`)].map(({ status }) => status);
  expect([statuses, (await applied()).archived]).toEqual([[200, 422, 500], ["4100000002"]]);
  const hold = await fixture.run(fixture.site.stall("archived-after"));
  const answer = post(`${planner}/archived?holds=after`);
  await fixture.run(hold.reached);
  const during = (await applied()).archived.length;
  await fixture.run(hold.release);
  expect([during, (await answer).status]).toEqual([2, 200]);
});

test("two rows can have one title and two job numbers", async () => {
  const jobs: string[] = [];
  const page = new HTMLRewriter().on("main li", { element: (element) => void jobs.push(element.getAttribute("data-job") ?? "") }).transform(await visit("/applying/tracker?twins"));
  await page.text();
  expect([(await partsOf("/applying/tracker?twins"))["rows"], jobs]).toEqual(["Route Planner|Route Planner|Route Planner|", ["4100000001", "4100000002", "4100000003"]]);
});

test("each opening, discarded and kept draft is counted for its own job", async () => {
  await post(`${welder}/openings`);
  const counts = [await post(`${planner}/openings`), await post(`${planner}/openings`)];
  await post(`${planner}/discarded`);
  await post(`${welder}/kept`);
  expect(await Promise.all(counts.map((answer) => answer.json()))).toEqual([{ openings: 1 }, { openings: 2 }]);
  expect(await applied()).toMatchObject({ applications: [], openings: ["4100000002", "4100000001", "4100000001"], discarded: ["4100000001"], kept: ["4100000002"] });
});

test("an archived job leaves the tracker for its archive, and a removed one leaves both", async () => {
  const rows = async () => Promise.all(["", "?stage=archived"].map(async (query) => (await partsOf(`/applying/tracker${query}`))["rows"]));
  await post(`${planner}/archived`);
  await post(`${welder}/removed`);
  expect(await rows()).toEqual(["Sign Painter. Apply for the user now|", "Route Planner|"]);
});

test("a row of the tracker has one menu button, or a second one without a size before it", async () => {
  await Promise.all([post(`${planner}/archived`), post(`${welder}/archived`)]);
  const menus = await Promise.all(["", "?two-menus"].map(async (query) => (await partsOf(`/applying/tracker${query}`))["menus"]));
  expect(menus).toEqual(["menu-4100000003|", "menu-without-size-4100000003 without a size|menu-4100000003|"]);
});

test("an unknown job, form, step, language or case is not found", async () => {
  const visits = await Promise.all(["/applying/jobs/1", `${planner}?form=paper`, `${planner}?steps=contact,sale`, `${planner}?lang=fr`, "/applying/tracker?lang=fr", "/applying/tracker?on-move=tile", `${planner}?answers=lots`, "/applying/other"].map(visit));
  expect([...visits, await post(`${planner}/sold`)].map(({ status }) => status)).toEqual(Array.from({ length: 9 }, () => 404));
});
