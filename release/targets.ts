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

export type Requirement = { readonly member: string; readonly mode?: "0755"; readonly sha256?: string };
export type Required = Readonly<Record<Target, readonly Requirement[]>>;

export const gstPlugin = { member: "usr/lib/ownmcp/gstreamer-1.0/libgsttauriasset.so", sha256: "7e94585bd146e20022df4fee574f10967840bae9ded3b5099a13b182cdb0d2f8" } as const;

export const required: Required = {
  "darwin-aarch64": [
    { member: "Contents/MacOS/ownmcp-desktop", mode: "0755" },
    { member: "Contents/MacOS/ownmcp", mode: "0755" },
    { member: "Contents/MacOS/ownmcp-stdio", mode: "0755" },
    { member: "Contents/MacOS/ownmcp-engine", mode: "0755" },
    { member: "Contents/Frameworks/ownmcp-sqlcipher.node" },
    { member: "Contents/Frameworks/libownmcp-icu.dylib" },
    { member: "Contents/Resources/icudt79l.dat" },
    { member: "Contents/Resources/repair.txt" },
    { member: "Contents/Resources/guides/local.txt" },
    { member: "Contents/Resources/guides/leave-client.txt" },
    { member: "Contents/Resources/guides/start-fresh.txt" },
    { member: "Contents/Resources/guides/signed-out.txt" },
    { member: "Contents/Resources/guides/events.txt" },
    { member: "Contents/Resources/guides/tailscale.txt" },
    { member: "Contents/Resources/guides/leave-remote.txt" },
  ],
  "windows-x86_64": [
    { member: "ownmcp-new/ownmcp-desktop.exe" },
    { member: "ownmcp-new/ownmcp.exe" },
    { member: "ownmcp-new/ownmcp-stdio.exe" },
    { member: "ownmcp-new/ownmcp-engine.exe" },
    { member: "ownmcp-new/ownmcp-sqlcipher.node" },
    { member: "ownmcp-new/ownmcp-icu.dll" },
    { member: "ownmcp-new/icudt79l.dat" },
    { member: "ownmcp-new/repair.txt" },
    { member: "ownmcp-new/guides/local.txt" },
    { member: "ownmcp-new/guides/leave-client.txt" },
    { member: "ownmcp-new/guides/start-fresh.txt" },
    { member: "ownmcp-new/guides/signed-out.txt" },
    { member: "ownmcp-new/guides/events.txt" },
    { member: "ownmcp-new/guides/tailscale.txt" },
    { member: "ownmcp-new/guides/leave-remote.txt" },
  ],
  "linux-x86_64": [
    { member: "usr/bin/ownmcp-desktop", mode: "0755" },
    { member: "usr/bin/ownmcp", mode: "0755" },
    { member: "usr/bin/ownmcp-stdio", mode: "0755" },
    { member: "usr/bin/ownmcp-engine", mode: "0755" },
    { member: "usr/lib/ownmcp/ownmcp-sqlcipher.node" },
    { member: "usr/lib/ownmcp/libownmcp-icu.so" },
    { member: "usr/lib/ownmcp/icudt79l.dat" },
    { member: "usr/lib/ownmcp/repair.txt" },
    { member: "usr/lib/ownmcp/guides/local.txt" },
    { member: "usr/lib/ownmcp/guides/leave-client.txt" },
    { member: "usr/lib/ownmcp/guides/start-fresh.txt" },
    { member: "usr/lib/ownmcp/guides/signed-out.txt" },
    { member: "usr/lib/ownmcp/guides/events.txt" },
    { member: "usr/lib/ownmcp/guides/tailscale.txt" },
    { member: "usr/lib/ownmcp/guides/leave-remote.txt" },
    gstPlugin,
    { member: "usr/share/applications/ownmcp.desktop" },
    { member: "usr/share/icons/hicolor/32x32/apps/ownmcp-desktop.png" },
    { member: "usr/share/icons/hicolor/48x48/apps/ownmcp-desktop.png" },
    { member: "usr/share/icons/hicolor/128x128/apps/ownmcp-desktop.png" },
    { member: "usr/share/icons/hicolor/256x256@2/apps/ownmcp-desktop.png" },
  ],
};
