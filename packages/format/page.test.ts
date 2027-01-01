import { describe, expect, test } from "bun:test";
import { Result, Schema } from "effect";
import { Page, SectionsTask } from "./page.ts";

const overview = {
  regions: {
    main: { select: "main", omit: ["aside"], characters: 20000 },
    similar: { select: "main aside", characters: 6000 },
  },
  fields: { name: "main h1" },
  links: [
    { kind: "company", path: "/company/{id}/" },
    { kind: "person", path: "/in/{id}/" },
  ],
  landing: ["/in/*/"],
} as const;

const postsSearch = {
  regions: { main: { select: "main", characters: 30000 } },
  links: [
    { kind: "person", path: "/in/{id}/" },
    { kind: "post", replies: ["urn:li:activity:", "urn:li:share:", "urn:li:ugcPost:"] },
  ],
  entries: { select: "main [role=\"listitem\"]", perLoad: 10, limit: "limit", most: 50 },
} as const;

const job = {
  regions: { main: { select: "main", characters: 20000 } },
  fields: { title: "main h1", company: "main a[href*=\"/company/\"]" },
  links: [{ kind: "apply", select: "main a[target=\"_blank\"]", outside: { unwrap: [{ path: "/safety/go/", query: "url" }] } }],
} as const;

const profile = {
  kind: "sections",
  head: { as: "person", input: "person", name: "name" },
  sections: {
    overview: { description: "Name, headline, place, About, and the shortened experience and education. Use it for who somebody is and where they work.", operation: "profileOverview", region: "main" },
    experience: { description: "Every position with company, dates and description. Use it for the career before the newest positions or for what somebody did in a job.", operation: "profileExperience" },
  },
  default: ["overview"],
} as const;

const myProfile = { ...profile, head: { as: "person", input: "person", operation: "me", id: "id" }, default: [], class: "ownProfile" } as const;

describe("the form of a page", () => {
  test("holds a profile with two regions, a list that loads more, and a link to another site", () => {
    for (const page of [overview, postsSearch, job]) expect(Result.isSuccess(Schema.decodeUnknownResult(Page)(page, { onExcessProperty: "error" }))).toBe(true);
  });

  test("lists sections for somebody named in the input and for the signed-in person", () => {
    for (const task of [profile, myProfile]) expect(Result.isSuccess(Schema.decodeUnknownResult(SectionsTask)(task, { onExcessProperty: "error" }))).toBe(true);
  });
});
