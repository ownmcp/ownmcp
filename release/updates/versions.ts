import { field, type Get, pages } from "../../scripts/github.ts";
import { repository } from "./addresses.ts";

const versionTag = /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/u;

export type Published = { readonly id: number; readonly version: string; readonly body: string };

const warning = /^> \[!WARNING\]\r?\n> Do not install OwnMCP \S+\. Install .*(?:\r?\n){0,2}/mu;

export const isStopped = (body: string) => warning.test(body);
export const withoutWarning = (body: string) => body.replace(warning, "");
export const isVersion = (text: string) => versionTag.test(`v${text}`);
export const isHigher = (version: string, other: string) => Bun.semver.order(version, other) > 0;

export const publishedIn = async (get: Get): Promise<readonly Published[]> =>
  (await pages(get, `repos/${repository}/releases?per_page=100`)).flatMap((release) => {
    const [version, id, body] = [versionTag.exec(String(field(release, "tag_name")))?.[1], field(release, "id"), field(release, "body")];
    return field(release, "draft") === false && version !== undefined && typeof id === "number" ? [{ id, version, body: typeof body === "string" ? body : "" }] : [];
  });
