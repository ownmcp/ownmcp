import manifest from "../package.json" with { type: "json" };

export const version = manifest.version;

export const targets = ["aarch64-apple-darwin", "x86_64-pc-windows-msvc", "x86_64-unknown-linux-gnu"] as const;

export type Target = (typeof targets)[number];

export const isTarget = (value: string): value is Target => targets.some((target) => target === value);

export const buildFormat = "ownmcp-build@1";

export const buildIdPattern = /^[0-9A-Za-z][0-9A-Za-z._-]{0,79}$/;

export type Build = { readonly target: Target | "development"; readonly id: string };

export const buildMarker = (build: Build) => `${buildFormat} ${build.target} ${build.id}`;

export const parseBuildMarker = (marker: string): Build => {
  const [format, target = "", id = "", ...rest] = marker.split(" ");
  if (format !== buildFormat || rest.length > 0 || !(isTarget(target) || target === "development") || !buildIdPattern.test(id)) throw new Error(`The embedded build ${JSON.stringify(marker)} is malformed.`);
  return { target, id };
};

declare const OWNMCP_BUILD: string | undefined;

export const build: Build = typeof OWNMCP_BUILD === "string" ? parseBuildMarker(OWNMCP_BUILD) : { target: "development", id: "development" };
