import { afterAll, beforeEach, expect, test } from "bun:test";
import path from "node:path";

type Issue = { readonly number: number; readonly title: string; readonly body: string; readonly assignees?: readonly string[]; readonly state: string };
const issues: Issue[] = [];
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: async (request) => {
    const number = Number(new URL(request.url).pathname.split("/").at(-1));
    if (request.method === "GET") return Response.json(issues.filter(({ state }) => state === "open"));
    const sent = (await request.json()) as Partial<Issue>;
    if (request.method === "POST") issues.push({ number: issues.length + 1, state: "open", title: "", body: "", ...sent });
    else issues.splice(number - 1, 1, { ...(issues[number - 1] as Issue), ...sent });
    return Response.json({});
  },
});
afterAll(() => server.stop(true));
beforeEach(() => {
  issues.length = 0;
});

const check = async (...words: readonly string[]) => {
  const child = Bun.spawn([process.execPath, "--no-install", path.join(import.meta.dir, "registry-state.ts"), ...words], {
    env: { ...process.env, GH_TOKEN: "none", GITHUB_REPOSITORY: "ownmcp/ownmcp", GITHUB_API_URL: `http://127.0.0.1:${server.port}` },
    stdout: "ignore",
    stderr: "ignore",
  });
  return { exitCode: await child.exited, issues: issues.map(({ title, state, assignees }) => ({ title, state, assignees })) };
};

test.each([
  ["registry", "The public recipe registry"],
  ["updates", "The public update feed"],
])("a red check of the %s opens one issue for the owner, and a green one closes it", async (line, title) => {
  const open = { title, state: "open", assignees: ["stickerdaniel"] };
  expect([await check(line, "success"), await check(line, "failure"), await check(line, "cancelled"), await check(line, "success")]).toEqual([
    { exitCode: 0, issues: [] },
    { exitCode: 0, issues: [open] },
    { exitCode: 0, issues: [open] },
    { exitCode: 0, issues: [{ ...open, state: "closed" }] },
  ]);
});

test("a green check of one line leaves the issue of the other one open", async () => {
  await check("updates", "failure");
  expect((await check("registry", "success")).issues.map(({ title, state }) => [title, state])).toEqual([["The public update feed", "open"]]);
});

test.each([[[]], [["updates"]], [["success"]], [["other", "success"]]])("the words %j are red and leave the issues as they are", async (words) => {
  expect(await check(...words)).toEqual({ exitCode: 1, issues: [] });
});
