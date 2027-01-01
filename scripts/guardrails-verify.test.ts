import { describe, expect, test } from "bun:test";
import { approvalViolations, drift, type Expected, type Fetch, type Json, perPage, readInventory } from "./guardrails-verify.ts";

const base = "https://api.github.com/repos/ownmcp/ownmcp";

const protection = {
  url: `${base}/branches/main/protection`,
  required_status_checks: {
    url: `${base}/branches/main/protection/required_status_checks`,
    strict: false,
    contexts: ["required"],
    contexts_url: `${base}/branches/main/protection/required_status_checks/contexts`,
    checks: [{ context: "required", app_id: 15368 }],
  },
  required_pull_request_reviews: { url: `${base}/branches/main/protection/required_pull_request_reviews`, required_approving_review_count: 0, require_code_owner_reviews: false, require_last_push_approval: false, dismiss_stale_reviews: false },
  enforce_admins: { url: `${base}/branches/main/protection/enforce_admins`, enabled: true },
  required_linear_history: { enabled: true },
  allow_force_pushes: { enabled: false },
};

const tagRuleset = {
  id: 7,
  name: "release tags",
  target: "tag",
  enforcement: "active",
  node_id: "RRS_1",
  _links: { self: { href: `${base}/rulesets/7` } },
  created_at: "2026-12-04T10:00:00Z",
  updated_at: "2026-12-04T10:00:00Z",
  bypass_actors: [],
  rules: [{ type: "update" }, { type: "deletion" }],
};

const policy = (enforcement: string) => ({
  id: 42,
  name: "workflow events",
  target: "actions",
  source_type: "Repository",
  source: "ownmcp/ownmcp",
  enforcement,
  conditions: { workflow_path: { include: ["~ALL"], exclude: [] } },
  rules: [{ type: "restrict_action_events", parameters: { allowed_events: ["push", "pull_request"] } }],
  node_id: "AP_1",
  _links: { self: { href: `${base}/actions/policies/42` } },
  created_at: "2026-12-04T10:00:00Z",
  updated_at: "2026-12-04T10:00:00Z",
});

const listed = ({ conditions: _, rules: __, ...summary }: ReturnType<typeof policy>) => summary;

type Answer = { status: number; body: Json; next?: boolean };

const responses = (overrides: Readonly<Record<string, Answer>> = {}): Fetch => {
  const answers: Readonly<Record<string, Answer>> = {
    "": { status: 200, body: { id: 1, name: "ownmcp", private: false, visibility: "public", html_url: "https://github.com/ownmcp/ownmcp", security_and_analysis: { secret_scanning: { status: "enabled" } } } },
    "/branches/main/protection": { status: 200, body: protection },
    "/rules/branches/main": { status: 200, body: [] },
    "/rulesets?includes_parents=true&per_page=100&page=1": { status: 200, body: [{ id: 7, name: "release tags", target: "tag", enforcement: "active" }] },
    "/rulesets/7?includes_parents=true": { status: 200, body: tagRuleset },
    "/actions/permissions": { status: 200, body: { enabled: true, allowed_actions: "all", sha_pinning_required: false } },
    "/actions/permissions/workflow": { status: 200, body: { default_workflow_permissions: "read", can_approve_pull_request_reviews: false } },
    "/actions/permissions/fork-pr-contributor-approval": { status: 200, body: { approval_policy: "first_time_contributors" } },
    "/private-vulnerability-reporting": { status: 200, body: { enabled: true } },
    "/immutable-releases": { status: 403, body: { message: "Must have admin rights to Repository." } },
    "/vulnerability-alerts": { status: 204, body: null },
    "/automated-security-fixes": { status: 422, body: { message: "Validation Failed" } },
    "/actions/policies?per_page=100&page=1": { status: 200, body: { total_count: 1, policies: [listed(policy("active"))] } },
    "/actions/policies/42": { status: 200, body: policy("active") },
    "/orgs/ownmcp/actions/policies?per_page=100&page=1": { status: 200, body: { total_count: 0, policies: [] } },
    ...overrides,
  };
  return async (path) => {
    const answer = answers[path.startsWith("/orgs/") ? path : path.replace("/repos/ownmcp/ownmcp", "")];
    if (answer === undefined) throw new Error(`No fixture for ${path}.`);
    return answer;
  };
};

const inventory = (overrides?: Readonly<Record<string, Answer>>) => readInventory(responses(overrides), "ownmcp/ownmcp");

describe("the settings inventory", () => {
  test("keeps the settings and drops links, ids of nodes and times", async () => {
    const read = await inventory();
    expect(read.mainProtection).toEqual({
      state: "value",
      value: {
        allow_force_pushes: { enabled: false },
        enforce_admins: { enabled: true },
        required_linear_history: { enabled: true },
        required_pull_request_reviews: { dismiss_stale_reviews: false, require_code_owner_reviews: false, require_last_push_approval: false, required_approving_review_count: 0 },
        required_status_checks: { checks: [{ app_id: 15368, context: "required" }], contexts: ["required"], strict: false },
      },
    });
    expect(read.repository).toEqual({ state: "value", value: { visibility: "public", private: false, security_and_analysis: { secret_scanning: { status: "enabled" } } } });
    expect(read.rulesets).toEqual({
      state: "value",
      value: [{ bypass_actors: [], enforcement: "active", id: 7, name: "release tags", rules: [{ type: "deletion" }, { type: "update" }], target: "tag" }],
    });
  });

  test("records forbidden, unavailable and disabled settings apart from values", async () => {
    const read = await inventory({ "/vulnerability-alerts": { status: 404, body: { message: "Vulnerability alerts are disabled." } } });
    expect([read.immutableReleases, read.automatedSecurityFixes, read.vulnerabilityAlerts]).toEqual([{ state: "forbidden" }, { state: "unavailable", status: 422 }, { state: "disabled" }]);
    expect((await inventory()).vulnerabilityAlerts).toEqual({ state: "value", value: true });
  });

  test("refuses an answer it cannot classify", async () => {
    await expect(inventory({ "/actions/permissions": { status: 500, body: null } })).rejects.toThrow("GitHub answered 500 for /actions/permissions.");
  });
});

describe("the comparison with the expected settings", () => {
  test("passes the same inventory in another key order", async () => {
    const read = await inventory();
    const reversed = (value: unknown): unknown =>
      Array.isArray(value) ? value.map(reversed) : typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value).reverse().map(([key, inner]) => [key, reversed(inner)])) : value;
    const reordered = reversed(read) as typeof read;
    expect(Object.keys(reordered)).not.toEqual(Object.keys(read));
    expect(drift(reordered, read)).toEqual([]);
  });

  test("passes two rulesets that GitHub lists in another order", async () => {
    const second = { ...tagRuleset, id: 8, name: "main", target: "branch" };
    const list = (first: Json, other: Json) => ({
      "/rulesets?includes_parents=true&per_page=100&page=1": { status: 200, body: [first, other] },
      "/rulesets/8?includes_parents=true": { status: 200, body: second },
    });
    const listed = await inventory(list({ id: 7 }, { id: 8 }));
    const reversed = await inventory(list({ id: 8 }, { id: 7 }));
    expect(drift(listed, reversed)).toEqual([]);
    const bypassed = await inventory({ ...list({ id: 8 }, { id: 7 }), "/rulesets/8?includes_parents=true": { status: 200, body: { ...second, bypass_actors: [{ actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "always" }] } } });
    expect(drift(listed, bypassed).map((line) => line.split(":")[0])).toEqual(["rulesets"]);
  });

  test("reads every page of the Actions policies and names a change on the second page", async () => {
    const full = Array.from({ length: perPage }, (_, index) => ({ ...policy("active"), id: 1000 + index }));
    const details = Object.fromEntries(full.map((entry) => [`/actions/policies/${entry.id}`, { status: 200, body: entry }]));
    const pages = (last: string) => ({
      "/actions/policies?per_page=100&page=1": { status: 200, body: { total_count: perPage + 1, policies: full.map(listed) }, next: true },
      "/actions/policies?per_page=100&page=2": { status: 200, body: { total_count: perPage + 1, policies: [listed(policy(last))] } },
      "/actions/policies/42": { status: 200, body: policy(last) },
      ...details,
    });
    const active = await inventory(pages("active"));
    expect(active.actionsPolicies?.state === "value" && JSON.stringify(active.actionsPolicies.value).match(/"id":/g)?.length).toBe(perPage + 1);
    expect(drift(active, await inventory(pages("disabled"))).map((line) => line.split(":")[0])).toEqual(["actionsPolicies"]);
  });

  test("follows the next link past a short page, stops without one, and refuses a later page without a list", async () => {
    const rulesets = (count: number, from: number) => Array.from({ length: count }, (_, index) => ({ id: from + index }));
    const details = Object.fromEntries(rulesets(70, 1).map(({ id }) => [`/rulesets/${id}?includes_parents=true`, { status: 200, body: { ...tagRuleset, id } }]));
    const first = { status: 200, body: rulesets(40, 1), next: true };
    const read = await inventory({ "/rulesets?includes_parents=true&per_page=100&page=1": first, "/rulesets?includes_parents=true&per_page=100&page=2": { status: 200, body: rulesets(30, 41) }, ...details });
    expect(read.rulesets?.state === "value" && Array.isArray(read.rulesets.value) && read.rulesets.value.length).toBe(70);
    await expect(inventory({ "/rulesets?includes_parents=true&per_page=100&page=1": first, "/rulesets?includes_parents=true&per_page=100&page=2": { status: 502, body: null }, ...details })).rejects.toThrow("GitHub answered 502 for page 2");
  });

  test("refuses a policy list shorter than its total count", async () => {
    const short = { status: 200, body: { total_count: 120, policies: Array.from({ length: 60 }, (_, index) => ({ ...policy("active"), id: index })) } };
    await expect(inventory({ "/actions/policies?per_page=100&page=1": short })).rejects.toThrow("GitHub listed 60 of 120 entries of /repos/ownmcp/ownmcp/actions/policies.");
  });

  test("names an Actions policy whose enforcement changed", async () => {
    const disabled = await inventory({ "/actions/policies?per_page=100&page=1": { status: 200, body: { total_count: 1, policies: [listed(policy("disabled"))] } }, "/actions/policies/42": { status: 200, body: policy("disabled") } });
    expect(drift(await inventory(), disabled).map((line) => line.split(":")[0])).toEqual(["actionsPolicies"]);
  });

  test("names an Actions policy whose workflows or events changed while its listing stayed the same, in the repository and the organization", async () => {
    const organization = (body: Json) => ({
      "/orgs/ownmcp/actions/policies?per_page=100&page=1": { status: 200, body: { total_count: 1, policies: [listed({ ...policy("active"), id: 51 })] } },
      "/orgs/ownmcp/actions/policies/51": { status: 200, body },
    });
    const read = await inventory(organization({ ...policy("active"), id: 51 }));
    const scoped = { ...policy("active"), conditions: { workflow_path: { include: [".github/workflows/metadata.yml"], exclude: [] } } };
    const widened = { ...policy("active"), rules: [{ type: "restrict_action_events", parameters: { allowed_events: ["push", "pull_request", "pull_request_target"] } }] };
    expect(drift(read, await inventory({ ...organization({ ...policy("active"), id: 51 }), "/actions/policies/42": { status: 200, body: scoped } })).map((line) => line.split(":")[0])).toEqual(["actionsPolicies"]);
    expect(drift(read, await inventory(organization({ ...widened, id: 51 }))).map((line) => line.split(":")[0])).toEqual(["organizationActionsPolicies"]);
  });

  test("keeps the listed policy next to details it cannot read, so a changed listing still differs", async () => {
    const unread = (summary: Json) => ({ "/actions/policies?per_page=100&page=1": { status: 200, body: { total_count: 1, policies: [summary] } }, "/actions/policies/42": { status: 403, body: null } });
    const recorded = await inventory(unread(listed(policy("active"))));
    expect(drift(await inventory(), recorded).map((line) => line.split(":")[0])).toEqual(["actionsPolicies"]);
    expect(drift(recorded, await inventory(unread(listed(policy("disabled"))))).map((line) => line.split(":")[0])).toEqual(["actionsPolicies"]);
    expect(drift(recorded, await inventory({ ...unread({ ...listed(policy("active")), id: 43 }), "/actions/policies/43": { status: 403, body: null } })).map((line) => line.split(":")[0])).toEqual(["actionsPolicies"]);
  });

  test("refuses Actions policy details that answer for another id", async () => {
    await expect(inventory({ "/actions/policies/42": { status: 200, body: { ...policy("active"), id: 43 } } })).rejects.toThrow("GitHub answered the details of Actions policy 42 with the id 43.");
  });

  test("names each setting that differs, is missing or is new", async () => {
    const read = await inventory();
    const changed = await inventory({ "/actions/permissions/workflow": { status: 200, body: { default_workflow_permissions: "write", can_approve_pull_request_reviews: false } } });
    const { rulesets: _, ...withoutRulesets } = read;
    expect(drift({ ...withoutRulesets, extra: { state: "disabled" } }, changed).map((line) => line.split(":")[0])).toEqual(["extra", "rulesets", "workflowPermissions"]);
  });
});

describe("the approval rule of a single maintainer", () => {
  const pullRequestRule = (parameters: Json) => ({ "/rules/branches/main": { status: 200, body: [{ type: "pull_request", ruleset_id: 9, parameters }] } });
  const open = { required_approving_review_count: 0, require_code_owner_review: false, require_last_push_approval: false, required_reviewers: [] };

  test("holds in .github/expected-settings.json", async () => {
    const expected: Expected = await Bun.file(new URL("../.github/expected-settings.json", import.meta.url)).json();
    expect(approvalViolations(expected.settings)).toEqual([]);
  });

  test("passes zero approvals, code-owner review off and a pull request rule without reviewers", async () => {
    expect(approvalViolations(await inventory(pullRequestRule(open)))).toEqual([]);
  });

  test("names a required approval, code-owner review and a path-scoped reviewer", async () => {
    const strict = await inventory({
      "/branches/main/protection": { status: 200, body: { ...protection, required_pull_request_reviews: { required_approving_review_count: 1, require_code_owner_reviews: true, require_last_push_approval: true } } },
      ...pullRequestRule({ ...open, required_reviewers: [{ minimum_approvals: 1, file_patterns: [".github/workflows/**"], reviewer: { id: 3, type: "Team" } }] }),
    });
    expect(approvalViolations(strict)).toEqual([
      "mainProtection requires 1 approvals instead of 0.",
      "mainProtection does not have code-owner review off.",
      "mainProtection does not have last-push approval off.",
      'mainRules has a pull request rule with path-scoped reviewers: [{"file_patterns":[".github/workflows/**"],"minimum_approvals":1,"reviewer":{"id":3,"type":"Team"}}].',
    ]);
  });

  test("names a ruleset whose pull request rule requires code owners, and settings it cannot read", async () => {
    const read = await inventory({ "/rulesets/7?includes_parents=true": { status: 200, body: { ...tagRuleset, rules: [{ type: "pull_request", parameters: { ...open, require_code_owner_review: true } }] } }, "/rules/branches/main": { status: 403, body: null } });
    expect(approvalViolations(read)).toEqual(["mainRules is not readable, so its approval rules are unknown.", "rulesets has a pull request rule without code-owner review off."]);
  });

  test("names a ruleset whose details it could not read and rule answers of the wrong shape, in the file and live alike", async () => {
    const unread = await inventory({ "/rulesets/7?includes_parents=true": { status: 404, body: { message: "Not Found" } }, "/rules/branches/main": { status: 200, body: { unexpected: "response" } } });
    expect(drift(unread, unread)).toEqual([]);
    expect(approvalViolations(unread)).toEqual(["mainRules is not a list.", 'rulesets holds a ruleset without readable rules: {"enforcement":"active","id":7,"name":"release tags","target":"tag","detail":{"state":"unavailable","status":404}}.']);
    const shapes = await inventory({ "/rulesets?includes_parents=true&per_page=100&page=1": { status: 200, body: { unexpected: "response" } }, ...pullRequestRule({ ...open, required_reviewers: "everyone" }) });
    expect(approvalViolations(shapes)).toEqual(['mainRules has a pull request rule with path-scoped reviewers: "everyone".', "rulesets is not a list."]);
    expect(approvalViolations(await inventory({ "/rules/branches/main": { status: 200, body: [{ type: "pull_request" }, { name: "untyped" }, { type: "pull_request", parameters: { required_approving_review_count: 0 } }] } }))).toEqual([
      "mainRules holds a rule without a type.",
      "mainRules has a pull request rule without code-owner review off.",
      "mainRules has a pull request rule without last-push approval off.",
      "mainRules has a pull request rule without parameters.",
    ]);
  });

  test("names a null reviewer list, an empty rule type, last-push approval and a ruleset without an id", async () => {
    const rules = await inventory({ "/rules/branches/main": { status: 200, body: [{ type: "pull_request", parameters: { ...open, required_reviewers: null } }, { type: "" }, { type: "pull_request", parameters: { ...open, require_last_push_approval: true } }] } });
    expect(approvalViolations(rules)).toEqual(["mainRules has a pull request rule with path-scoped reviewers: null.", "mainRules has a pull request rule without last-push approval off.", "mainRules holds a rule without a type."]);
    const settings = await inventory();
    expect(approvalViolations({ ...settings, rulesets: { state: "value", value: [{ rules: [] }] } })).toEqual(['rulesets holds a ruleset without readable rules: {"rules":[]}.']);
  });

  test("names a ruleset whose details it could not read even when its listing carries rules", async () => {
    const unread = await inventory({
      "/rulesets?includes_parents=true&per_page=100&page=1": { status: 200, body: [{ id: 7, name: "release tags", target: "tag", enforcement: "active", rules: [], detail: null }] },
      "/rulesets/7?includes_parents=true": { status: 404, body: null },
    });
    expect(drift(unread, unread)).toEqual([]);
    expect(approvalViolations(unread)).toEqual(['rulesets holds a ruleset without readable rules: {"detail":{"state":"unavailable","status":404},"enforcement":"active","id":7,"name":"release tags","rules":[],"target":"tag"}.']);
  });

  test("refuses ruleset details that answer for another id or without one", async () => {
    await expect(inventory({ "/rulesets/7?includes_parents=true": { status: 200, body: { ...tagRuleset, id: 8 } } })).rejects.toThrow("GitHub answered the details of ruleset 7 with the id 8.");
    await expect(inventory({ "/rulesets/7?includes_parents=true": { status: 200, body: { rules: [] } } })).rejects.toThrow("GitHub answered the details of ruleset 7 with the id null.");
  });
});
