import manifest from "../package.json" with { type: "json" };

export const version = manifest.version;

export const targets = ["darwin-aarch64", "windows-x86_64", "linux-x86_64"] as const;

export type Target = (typeof targets)[number];

export const isTarget = (value: string): value is Target => targets.some((target) => target === value);

export const rustTargets: { readonly [triple: string]: Target } = { "aarch64-apple-darwin": "darwin-aarch64", "x86_64-pc-windows-msvc": "windows-x86_64", "x86_64-unknown-linux-gnu": "linux-x86_64" };

export const buildIdPattern = /^[A-Za-z0-9._-]{1,64}$/;

export type Build = { readonly target: Target | "development"; readonly id: string };

export const buildMarker = (build: Build) => `ownmcp-build:${build.target}:${build.id}`;

export const parseBuildMarker = (marker: string): Build => {
  const [format, target = "", id = "", ...rest] = marker.split(":");
  if (format !== "ownmcp-build" || rest.length > 0 || !(isTarget(target) || target === "development") || !buildIdPattern.test(id)) throw new Error(`The embedded build ${JSON.stringify(marker)} is malformed.`);
  return { target, id };
};

declare const OWNMCP_BUILD: string | undefined;

export const build: Build = typeof OWNMCP_BUILD === "string" ? parseBuildMarker(OWNMCP_BUILD) : { target: "development", id: "development" };
