import { readFileSync } from "node:fs";

export type Page = { readonly body: unknown; readonly next: string | undefined };
export type Get = (url: string) => Promise<Page>;
export type Post = (url: string, body: unknown) => Promise<unknown>;

export class GitHubError extends Error {}

export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
export const field = (value: unknown, key: string): unknown => (isObject(value) ? value[key] : undefined);

const nextLink = (header: string | null): string | undefined => /<([^>]+)>;\s*rel="next"/u.exec(header ?? "")?.[1];

const limitText = ({ status, headers }: Response): string => {
  const [remaining, reset] = [headers.get("x-ratelimit-remaining"), Number(headers.get("x-ratelimit-reset"))];
  if ((status !== 403 && status !== 429) || remaining === null || !reset) return "";
  return ` The limit "${headers.get("x-ratelimit-resource") ?? "unnamed"}" has ${remaining} requests left and resets at ${new Date(reset * 1000).toISOString()}.`;
};

export const client = (token: string, root = "https://api.github.com"): { readonly get: Get; readonly post: Post; readonly patch: Post; readonly put: Post } => {
  const call = async (method: "GET" | "POST" | "PATCH" | "PUT", url: string, body?: unknown): Promise<Page> => {
    const target = url.startsWith("https://") ? url : `${root}/${url}`;
    if (!target.startsWith(`${root}/`)) throw new GitHubError(`GitHub pointed outside ${root}: ${url}.`);
    const unanswered = (error: unknown): never => {
      throw new GitHubError(`GitHub gave no answer for ${method} ${url}: ${String(error)}`);
    };
    const response = await fetch(target, {
      method,
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-GitHub-Api-Version": "2022-11-28" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }).catch(unanswered);
    if (!response.ok) throw new GitHubError(`GitHub answered ${response.status} for ${method} ${url}.${limitText(response)}`);
    return { body: await response.json().catch(unanswered), next: nextLink(response.headers.get("link")) };
  };
  return { get: (url) => call("GET", url), post: async (url, body) => (await call("POST", url, body)).body, patch: async (url, body) => (await call("PATCH", url, body)).body, put: async (url, body) => (await call("PUT", url, body)).body };
};

export const pages = async (get: Get, url: string, items: (body: unknown) => unknown = (body) => body): Promise<readonly unknown[]> => {
  const all: unknown[] = [];
  for (let next: string | undefined = url; next !== undefined; ) {
    const page: Page = await get(next);
    const list = items(page.body);
    if (!Array.isArray(list)) throw new GitHubError(`GitHub returned no list for ${next}.`);
    all.push(...list);
    next = page.next;
  }
  return all;
};

export const keepIssue = async ({ get, post, patch, repo, title, body, assignee }: { readonly get: Get; readonly post: Post; readonly patch: Post; readonly repo: string; readonly title: string; readonly body: string | undefined; readonly assignee?: string }): Promise<void> => {
  const listed = await pages(get, `repos/${repo}/issues?state=open&creator=${encodeURIComponent("github-actions[bot]")}&per_page=100`);
  const open = listed.find((issue) => field(issue, "title") === title && field(issue, "pull_request") === undefined);
  const number = field(open, "number");
  if (open !== undefined && typeof number !== "number") throw new GitHubError("GitHub returned no issue number.");
  const url = `repos/${repo}/issues/${String(number)}`;
  if (body === undefined) {
    if (open !== undefined) await patch(url, { state: "closed", state_reason: "completed" });
  } else if (open === undefined) await post(`repos/${repo}/issues`, { title, body, ...(assignee === undefined ? {} : { assignees: [assignee] }) });
  else if (field(open, "body") !== body) await patch(url, { body });
};

export const readEvent = (): unknown => {
  const file = process.env.GITHUB_EVENT_PATH;
  if (!file) throw new GitHubError("GITHUB_EVENT_PATH names no event.");
  return JSON.parse(readFileSync(file, "utf8"));
};

export const workflowText = (text: string): string => text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
