import type { Target } from "./version.ts";

export type State = "answering" | "refused" | "not_answering" | "unknown";

export const repair: { readonly [S in State]: string } = {
  answering: "Retry your original client and check its read on this device.",
  not_answering: "Check the phase of the OwnMCP shell, open OwnMCP in your desktop session, quit and reopen it if it was open, and run ownmcp-engine doctor again.",
  refused: "Leave the endpoint in place and repair the local OwnMCP installation.",
  unknown: "Run ownmcp-engine doctor again in your desktop session, and repair the local OwnMCP installation if the engine stays unknown.",
};

type Layout = { readonly engine: string; readonly guides: string; readonly reinstall: (release: string) => readonly string[]; readonly data: string };

const layouts: { readonly [T in Target | "development"]: Layout } = {
  "darwin-aarch64": {
    engine: "OwnMCP.app/Contents/MacOS/ownmcp-engine, inside the Applications folder that holds OwnMCP.app",
    guides: "OwnMCP.app/Contents/Resources/guides, inside the Applications folder that holds OwnMCP.app",
    reinstall: (release) => ["Quit OwnMCP from its menu bar icon.", `Open your saved and verified OwnMCP_${release}_aarch64.dmg and drag OwnMCP.app onto Applications, replacing the installed copy.`],
    data: "~/Library/Application Support/dev.ownmcp.desktop",
  },
  "windows-x86_64": {
    engine: "ownmcp-engine.exe, in the OwnMCP installation folder that holds this repair.txt (%LOCALAPPDATA%\\OwnMCP by default)",
    guides: "guides, in the OwnMCP installation folder that holds this repair.txt",
    reinstall: (release) => ["Quit OwnMCP from its tray icon.", `Run your saved and verified OwnMCP_${release}_x64-setup.exe again.`],
    data: "%APPDATA%\\dev.ownmcp.desktop and %LOCALAPPDATA%\\dev.ownmcp.desktop",
  },
  "linux-x86_64": {
    engine: "/usr/bin/ownmcp-engine",
    guides: "/usr/lib/ownmcp/guides",
    reinstall: (release) => [
      "Finish any interrupted package setup in a terminal: sudo dpkg --configure -a",
      `In the folder that holds your saved and verified OwnMCP_${release}_amd64.deb, run: sudo apt-get install ./OwnMCP_${release}_amd64.deb`,
    ],
    data: "~/.local/share/dev.ownmcp.desktop",
  },
  development: {
    engine: "the ownmcp-engine of this development build",
    guides: "docs/guides in the repository",
    reinstall: () => ["Rebuild the engine from the repository."],
    data: "the data directory of the OwnMCP desktop app",
  },
};

export const guide = (target: Target | "development", release: string) => {
  const layout = layouts[target];
  return [
    `OwnMCP ${release} for ${target}: first repair`,
    `Engine: ${layout.engine}`,
    `Guides: ${layout.guides}`,
    "Run the engine with the argument doctor in a terminal. It prints the state of the engine and the next step.",
    ...Object.entries(repair).map(([state, text]) => `${state}: ${text}`),
    "To repair the local OwnMCP installation:",
    ...layout.reinstall(release).map((step, index) => `${index + 1}. ${step}`),
    `The repair keeps your data in ${layout.data}.`,
  ];
};
