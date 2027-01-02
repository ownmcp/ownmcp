import { createHash } from "node:crypto";

export const versionHeader = "x-site-version";
export const siteVersion = "2.0.0";

const jsonType = "application/vnd.example.normalized+json+2.1";

export const mixedId = (plain: string) => createHash("sha256").update(plain).digest("base64").replace(/[^A-Za-z\d]/gu, "").slice(0, 30);

export const lacksVersion = (path: string, version: string | undefined) => /^\/(?:api|transport)\//u.test(path) && version !== siteVersion;

export const strictType = (type: string | null | undefined, destination: string | undefined) => {
  if (type === "application/json") return jsonType;
  return destination === "empty" && type?.startsWith("text/html") === true ? "application/octet-stream" : undefined;
};
