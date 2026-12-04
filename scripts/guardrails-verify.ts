export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

export type Reading =
  | { readonly state: "value"; readonly value: Json }
  | { readonly state: "disabled" }
  | { readonly state: "forbidden" }
  | { readonly state: "unavailable"; readonly status: number };

export type Inventory = Readonly<Record<string, Reading>>;

export type Expected = { readonly repository: string; readonly settings: Inventory };

export type Fetch = (path: string) => Promise<{ readonly status: number; readonly body: Json; readonly next?: boolean }>;

type Pages = { readonly items: string | undefined; readonly entry: "ruleset" | "Actions policy" };

type Source = { readonly path: string; readonly organization?: true; readonly presence?: true; readonly pick?: (value: Json) => Json; readonly pages?: Pages };

export const perPage = 100;

const apiVersion = "2026-03-10";

const volatile = new Set(["_links", "node_id", "created_at", "updated_at", "current_user_can_bypass"]);

const isObject = (value: Json): value is { readonly [key: string]: Json } => typeof value === "object" && value !== null && !Array.isArray(value);

const byContent = (left: Json, right: Json) => {
  const [a, b] = [JSON.stringify(left), JSON.stringify(right)];
  return a < b ? -1 : a > b ? 1 : 0;
};

export const stable = (value: Json): Json => {
  if (Array.isArray(value)) return value.map(stable).sort(byContent);
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .filter((key) => !volatile.has(key) && !key.endsWith("url"))
      .sort()
      .map((key) => [key, stable(value[key] ?? null)]),
  );
};

const field = (value: Json, keys: readonly string[]): Json => (isObject(value) ? Object.fromEntries(keys.map((key) => [key, value[key] ?? null])) : value);

const sources: Readonly<Record<string, Source>> = {
  repository: { path: "", pick: (value) => field(value, ["visibility", "private", "security_and_analysis"]) },
  mainProtection: { path: "/branches/main/protection" },
  mainRules: { path: "/rules/branches/main" },
  rulesets: { path: "/rulesets?includes_parents=true", pages: { items: undefined, entry: "ruleset" } },
  actionsPermissions: { path: "/actions/permissions" },
  workflowPermissions: { path: "/actions/permissions/workflow" },
  forkPullRequestApproval: { path: "/actions/permissions/fork-pr-contributor-approval" },
  privateVulnerabilityReporting: { path: "/private-vulnerability-reporting" },
  immutableReleases: { path: "/immutable-releases" },
  vulnerabilityAlerts: { path: "/vulnerability-alerts", presence: true },
  automatedSecurityFixes: { path: "/automated-security-fixes" },
  actionsPolicies: { path: "/actions/policies", pages: { items: "policies", entry: "Actions policy" } },
  organizationActionsPolicies: { path: "/actions/policies", organization: true, pages: { items: "policies", entry: "Actions policy" } },
};

const classify = (source: Source, status: number, body: Json): Reading => {
  if (source.presence && status === 204) return { state: "value", value: true };
  if (source.presence && status === 404) return { state: "disabled" };
  if (status === 200) return { state: "value", value: stable(source.pick ? source.pick(body) : body) };
  if (status === 403) return { state: "forbidden" };
  if (status === 404 || status === 409 || status === 422) return { state: "unavailable", status };
  throw new Error(`GitHub answered ${status} for ${source.path || "the repository"}.`);
};

const pageItems = (body: Json, items: string | undefined): readonly Json[] | undefined => {
  const list = items === undefined ? body : isObject(body) ? body[items] : undefined;
  return Array.isArray(list) ? list : undefined;
};

const readDetails = async (fetch: Fetch, prefix: string, listPath: string, { items, entry }: Pages, reading: Reading): Promise<Reading> => {
  const listed = reading.state === "value" ? pageItems(reading.value, items) : undefined;
  if (reading.state !== "value" || listed === undefined) return reading;
  const [list, query] = listPath.split("?");
  const details = await Promise.all(
    listed.map(async (item) => {
      const id = isObject(item) ? item.id : null;
      if (typeof id !== "number") throw new Error(`GitHub listed ${/^[AEIOU]/.test(entry) ? "an" : "a"} ${entry} without a numeric id.`);
      const path = `${list}/${id}`;
      const { status, body } = await fetch(`${prefix}${path}${query === undefined ? "" : `?${query}`}`);
      if (status === 200 && (!isObject(body) || body.id !== id)) throw new Error(`GitHub answered the details of ${entry} ${id} with the id ${JSON.stringify(isObject(body) ? (body.id ?? null) : body)}.`);
      const detail = classify({ path }, status, body);
      return detail.state === "value" ? detail.value : { ...(isObject(item) ? item : {}), detail };
    }),
  );
  return { state: "value", value: items === undefined ? details : { ...(isObject(reading.value) ? reading.value : {}), [items]: details } };
};

const readPages = async (fetch: Fetch, path: string, items: string | undefined) => {
  const collected: Json[] = [];
  for (let page = 1; ; page += 1) {
    const answer = await fetch(`${path}${path.includes("?") ? "&" : "?"}per_page=${perPage}&page=${page}`);
    const found = answer.status === 200 ? pageItems(answer.body, items) : undefined;
    if (found === undefined && page === 1) return answer;
    if (found === undefined) throw new Error(`GitHub answered ${answer.status} for page ${page} of ${path} without a list.`);
    collected.push(...found);
    if (answer.next === true) continue;
    const total = isObject(answer.body) ? answer.body.total_count : undefined;
    if (items !== undefined && total !== collected.length) throw new Error(`GitHub listed ${collected.length} of ${JSON.stringify(total ?? null)} entries of ${path}.`);
    return { status: 200, body: items === undefined ? collected : { ...(isObject(answer.body) ? answer.body : {}), [items]: collected } };
  }
};

export const readInventory = async (fetch: Fetch, repository: string): Promise<Inventory> => {
  const base = `/repos/${repository}`;
  const organization = `/orgs/${repository.split("/")[0]}`;
  const entries = await Promise.all(
    Object.entries(sources).map(async ([name, source]) => {
      const prefix = source.organization ? organization : base;
      const path = `${prefix}${source.path}`;
      const { status, body } = source.pages ? await readPages(fetch, path, source.pages.items) : await fetch(path);
      const reading = classify(source, status, body);
      return [name, source.pages ? await readDetails(fetch, prefix, source.path, source.pages, reading) : reading] as const;
    }),
  );
  return Object.fromEntries(entries);
};

const canonical = (reading: Reading | undefined) => (reading === undefined ? undefined : JSON.stringify(stable(reading)));

export const drift = (expected: Inventory, actual: Inventory): string[] =>
  [...new Set([...Object.keys(expected), ...Object.keys(actual)])]
    .sort()
    .filter((name) => canonical(expected[name]) !== canonical(actual[name]))
    .map((name) => `${name}: expected ${canonical(expected[name]) ?? "nothing"}, read ${canonical(actual[name]) ?? "nothing"}`);

type RuleList = { readonly rules: readonly Json[]; readonly unread: readonly string[] };

const ruleLists = (name: "mainRules" | "rulesets", reading: Reading | undefined): RuleList => {
  if (reading?.state !== "value") return { rules: [], unread: [`${name} is not readable, so its approval rules are unknown.`] };
  if (!Array.isArray(reading.value)) return { rules: [], unread: [`${name} is not a list.`] };
  if (name === "mainRules") return { rules: reading.value, unread: [] };
  return reading.value.reduce<RuleList>(
    (found, ruleset) =>
      isObject(ruleset) && typeof ruleset.id === "number" && Array.isArray(ruleset.rules) && !("state" in ruleset) && !("detail" in ruleset)
        ? { rules: [...found.rules, ...ruleset.rules], unread: found.unread }
        : { rules: found.rules, unread: [...found.unread, `rulesets holds a ruleset without readable rules: ${JSON.stringify(ruleset)}.`] },
    { rules: [], unread: [] },
  );
};

const pullRequestViolations = (name: string, rule: Json): string[] => {
  if (!isObject(rule) || typeof rule.type !== "string" || rule.type === "") return [`${name} holds a rule without a type.`];
  if (rule.type !== "pull_request") return [];
  const parameters = rule.parameters ?? null;
  if (!isObject(parameters)) return [`${name} has a pull request rule without parameters.`];
  const reviewers = "required_reviewers" in parameters ? parameters.required_reviewers : [];
  return [
    ...(parameters.required_approving_review_count === 0 ? [] : [`${name} has a pull request rule with ${JSON.stringify(parameters.required_approving_review_count ?? null)} required approvals.`]),
    ...(parameters.require_code_owner_review === false ? [] : [`${name} has a pull request rule without code-owner review off.`]),
    ...(parameters.require_last_push_approval === false ? [] : [`${name} has a pull request rule without last-push approval off.`]),
    ...(Array.isArray(reviewers) && reviewers.length === 0 ? [] : [`${name} has a pull request rule with path-scoped reviewers: ${JSON.stringify(reviewers)}.`]),
  ];
};

export const approvalViolations = (settings: Inventory): string[] => {
  const protection = settings.mainProtection;
  const reviews = protection?.state === "value" && isObject(protection.value) ? (protection.value.required_pull_request_reviews ?? null) : null;
  const branch = isObject(reviews)
    ? [
        ...(reviews.required_approving_review_count === 0 ? [] : [`mainProtection requires ${JSON.stringify(reviews.required_approving_review_count ?? null)} approvals instead of 0.`]),
        ...(reviews.require_code_owner_reviews === false ? [] : ["mainProtection does not have code-owner review off."]),
        ...(reviews.require_last_push_approval === false ? [] : ["mainProtection does not have last-push approval off."]),
      ]
    : ["mainProtection has no readable pull request review settings."];
  const rules = (["mainRules", "rulesets"] as const).flatMap((name) => {
    const { rules: listed, unread } = ruleLists(name, settings[name]);
    return [...unread, ...listed.flatMap((rule) => pullRequestViolations(name, rule))];
  });
  return [...branch, ...rules];
};

export const githubFetch =
  (token: string): Fetch =>
  async (path) => {
    const response = await fetch(`https://api.github.com${path}`, {
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "x-github-api-version": apiVersion },
    });
    const text = await response.text();
    return { status: response.status, body: text === "" ? null : (JSON.parse(text) as Json), next: /<[^>]*>;\s*rel="next"/.test(response.headers.get("link") ?? "") };
  };

const expectedFile = new URL("../.github/expected-settings.json", import.meta.url);

if (import.meta.main) {
  const token = Bun.env.GH_TOKEN ?? Bun.env.GITHUB_TOKEN;
  if (!token) throw new Error("Set GH_TOKEN to a token that can read the repository's administration settings, for example GH_TOKEN=$(gh auth token).");
  const expected = (await Bun.file(expectedFile).json()) as Expected;
  const actual = await readInventory(githubFetch(token), expected.repository);
  if (Bun.argv.includes("--print")) {
    console.log(JSON.stringify({ repository: expected.repository, settings: actual }, null, 2));
  } else {
    const found = [...drift(expected.settings, actual), ...approvalViolations(expected.settings).map((line) => `expected file: ${line}`), ...approvalViolations(actual).map((line) => `live: ${line}`)];
    for (const line of found) console.error(line);
    console.log(found.length === 0 ? `The settings of ${expected.repository} match .github/expected-settings.json.` : `${found.length} settings differ.`);
    process.exitCode = found.length === 0 ? 0 : 1;
  }
}
