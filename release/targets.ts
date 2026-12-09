export const targets = ["darwin-aarch64", "windows-x86_64", "linux-x86_64"] as const;
export type Target = (typeof targets)[number];

export const kinds = ["dmg", "app", "nsis", "deb"] as const;
export type Kind = (typeof kinds)[number];

export const kindsOf = {
  "darwin-aarch64": ["dmg", "app"],
  "windows-x86_64": ["nsis"],
  "linux-x86_64": ["deb"],
} as const satisfies Record<Target, readonly Kind[]>;

export const updaterKinds: ReadonlySet<Kind> = new Set(["app", "nsis", "deb"]);

export const buildMarker = (target: Target, buildId: string) => `ownmcp-build:${target}:${buildId}`;
