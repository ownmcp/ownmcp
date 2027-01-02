import { describe, expect, test } from "bun:test";
import { Unlisted } from "@ownmcp.dev/contracts/unlisted";
import { DateTime, Schema } from "effect";
import { captureReport, connectReport, deletionReport, integrationReport, renewalReport, undoReport } from "./reports.ts";

const destination = "/home/ada/.claude.json";

const entry = '{\n  "mcpServers": {\n    "ownmcp": {}\n  }\n}\n';

const step = { kind: "add", key: "mcpServers.ownmcp", entry, after: "Start again." } as const;

describe("what the command line says about a connect", () => {
  test("gives the command to run, with quotes around a path that has spaces", () => {
    const command = ["claude", "mcp", "add", "ownmcp", "--", "/opt/Own MCP/ownmcp-stdio", "--client-profile", "claude-code"];
    expect(connectReport({ state: "client_managed", destination, reason: "existing_file", step: { ...step, command } }, { client: "claude-code" })).toBe(
      'Claude Code is not connected yet.\n\nRun this command:\n\n  claude mcp add ownmcp -- "/opt/Own MCP/ownmcp-stdio" --client-profile claude-code\n\nStart again.',
    );
  });

  test("gives the entry and its file for a program without a command", () => {
    expect(connectReport({ state: "client_managed", destination, reason: "missing_directory", step }, { client: "claude-desktop" })).toBe(
      `Claude is not connected yet.\n\nAdd this entry to ${destination} and keep any existing entries. If the file does not exist yet, create it with this content:\n\n  {\n    "mcpServers": {\n      "ownmcp": {}\n    }\n  }\n\nStart again.`,
    );
  });

  test.each([
    ["the whole content of a file that is not there", "whole_file", entry, `Create ${destination} with this content. If there is an empty file already, use that one:\n\n  {\n    "mcpServers": {\n      "ownmcp": {}\n    }\n  }`],
    ["the place inside a file that has settings alone", "start_of_file", '"mcpServers": {},\n', `Open ${destination}, add this entry right after the first {, and keep everything else in the file:\n\n  "mcpServers": {},`],
    ["the place inside a file with other servers", "start_of_servers", '"ownmcp": {},\n', `Open ${destination}, find mcpServers, add this entry right after the { that follows it, and keep everything else in the file:\n\n  "ownmcp": {},`],
  ] as const)("names %s", (_, place, text, shown) => {
    expect(connectReport({ state: "client_managed", destination, reason: "existing_file", step: { ...step, place, entry: text } }, { client: "antigravity-desktop" })).toBe(`Antigravity is not connected yet.\n\n${shown}\n\nStart again.`);
  });

  test("says that the code editor of Grok Build cannot use OwnMCP yet, above the entry, for an older entry and for a finished one", () => {
    const refusal = "OwnMCP does not work with its code editor yet.";
    const file = "/home/ada/.cursor/mcp.json";
    const managed = { state: "client_managed", destination: file, step } as const;
    const shown = '  {\n    "mcpServers": {\n      "ownmcp": {}\n    }\n  }\n\nStart again.';
    expect([
      connectReport({ ...managed, reason: "missing_directory" }, { client: "grok-build" }),
      connectReport({ ...managed, reason: "replacement" }, { client: "grok-build" }),
      connectReport({ state: "already_configured", destination: file }, { client: "grok-build" }),
    ]).toEqual([
      `Grok Build is not connected yet. ${refusal}\n\nAdd this entry to ${file} and keep any existing entries. If the file does not exist yet, create it with this content:\n\n${shown}`,
      `Grok Build still has an older entry for OwnMCP. ${refusal}\n\nReplace mcpServers.ownmcp in ${file} with this:\n\n${shown}`,
      `Grok Build is already connected through ${file}. ${refusal}`,
    ]);
  });

  test("names the file for the Claude app, the way without a double click, and what comes next", () => {
    const file = "/home/ada/OwnMCP.mcpb";
    expect(connectReport({ state: "client_managed", destination: file, reason: "extension", step: { kind: "add", key: "OwnMCP", after: "Then start a new chat in Claude." } }, { client: "claude-desktop" })).toBe(
      `Claude is not connected yet.\n\nOpen this file with Claude:\n\n  ${file}\n\nClaude asks if you want to install OwnMCP. It warns you about access to your computer and can ask twice. Select "Install" each time.\n\nIf Claude does not ask, open Settings in Claude, then "Desktop app", and select "Manage" next to "Extensions". Select "Advanced settings", then "Install extension", and choose the file.\n\nThen start a new chat in Claude.`,
    );
  });

  test("says that a program is connected and what to do next", () => {
    expect(connectReport({ state: "applied", receipt: "r", destination, readiness: "unverified", next: "Start again." }, { client: "claude-code" })).toBe(`Claude Code is connected through ${destination}.\nStart again.`);
  });

  test("gives the two commands that replace an older entry, in their order", () => {
    const command = ["claude", "mcp", "add", "ownmcp"];
    expect(connectReport({ state: "client_managed", destination, reason: "replacement", step: { ...step, commandBefore: ["claude", "mcp", "remove", "ownmcp"], command } }, { client: "claude-code" })).toBe(
      "Claude Code still has an older entry for OwnMCP.\n\nRun these two commands, one after the other:\n\n  claude mcp remove ownmcp\n  claude mcp add ownmcp\n\nStart again.",
    );
  });

  test("says what to do with a file that it cannot read any more, and names what else is gone", () => {
    const broken = { state: "unresolved", operation: "o", destination, observed: "unreadable", step } as const;
    const sentence = `OwnMCP cannot read ${destination} any more. Repair it in an editor, then run the same command again.`;
    expect([connectReport(broken, { client: "claude-code" }), connectReport({ ...broken, changed: ["mcpServers.notes"] }, { client: "claude-code" })]).toEqual([
      sentence,
      `${sentence}\n\nSomething else in ${destination} changed or disappeared at the same moment: mcpServers.notes. Check it in the file. OwnMCP keeps no copy.`,
    ]);
  });

  test("gives the value alone for the arguments of an older entry", () => {
    const value = '["--client-profile", "work"]\n';
    expect(connectReport({ state: "client_managed", destination, reason: "replacement", step: { ...step, key: "mcpServers.ownmcp.args", entry: value } }, { client: "claude-code" })).toBe(
      `Claude Code still has an older entry for OwnMCP.\n\nSet the value of mcpServers.ownmcp.args in ${destination} to this:\n\n  ["--client-profile", "work"]\n\nStart again.`,
    );
  });

  test("names what else changed in the file, at a connect and at an undo", () => {
    const changed = ["mcpServers.github", "mcpServers.notes"];
    const warning = `Something else in ${destination} changed or disappeared at the same moment: mcpServers.github and mcpServers.notes. Check it in the file. OwnMCP keeps no copy.`;
    expect([
      connectReport({ state: "applied", receipt: "r", destination, readiness: "unverified", next: "Start again.", changed }, { client: "claude-code" }),
      undoReport({ state: "removed", destination, changed }, { client: "claude-code" }),
    ]).toEqual([
      `Claude Code is connected through ${destination}.\nStart again.\n\n${warning}`,
      `Claude Code is disconnected from OwnMCP. The entry for OwnMCP is gone from ${destination}.\n\n${warning}`,
    ]);
  });

  test("names the profile when it is not the one of the program", () => {
    expect(connectReport({ state: "already_configured", destination, profile: "work" }, { client: "claude-code" })).toBe(`Claude Code is already connected through ${destination}.\n\nClaude Code uses the work profile in OwnMCP.`);
  });

  test("names an assistant that has its access back with it", () => {
    expect(connectReport({ state: "already_configured", destination, alsoConnected: ["codex-cli"] }, { client: "claude-code" })).toBe(
      `Claude Code is already connected through ${destination}.\n\nCodex uses the same profile, so it has its access back too.`,
    );
  });

  test("says that a profile has no access and where a person changes that", () => {
    expect(connectReport({ state: "already_configured", destination, profile: "work", withoutAccess: "work" }, { client: "claude-code" })).toBe(
      `Claude Code is already connected through ${destination}.\n\nThe work profile has no access to any accounts. Open OwnMCP, go to Assistants, and choose which accounts it can use.`,
    );
  });

  test("names the installed version of an assistant that cannot use OwnMCP yet, and when to run the command again", () => {
    expect(connectReport({ state: "not_supported", build: "2.0.25" }, { client: "grok-terminal" })).toBe(
      "Grok Build version 2.0.25 cannot use OwnMCP yet, and no settings were changed. If a later version of Grok Build adds support, run this command again after updating.",
    );
  });
});

describe("what the command line says about an undo", () => {
  test("gives the command that removes the entry", () => {
    expect(undoReport({ state: "client_managed", destination, reason: "shared_file", step: { kind: "remove", key: step.key, command: ["claude", "mcp", "remove", "ownmcp"], after: "Start again." } }, { client: "claude-code" })).toBe(
      "Claude Code is disconnected from OwnMCP. Its settings still have the entry for OwnMCP.\n\nRun this command:\n\n  claude mcp remove ownmcp\n\nStart again.",
    );
  });

  test("says how to remove the extension that is still in the Claude app", () => {
    expect(undoReport({ state: "client_managed", destination, reason: "extension", step: { kind: "remove", key: "OwnMCP", after: "" } }, { client: "claude-desktop" })).toBe(
      `Claude is disconnected from OwnMCP. It still has the extension OwnMCP in ${destination}.\n\nTo remove it, open Settings in Claude, then "Desktop app", select "Manage" next to "Extensions" and uninstall OwnMCP.`,
    );
  });

  test("gives the step for our entry, and promises no end of all access when another entry stands beside it", () => {
    const step = { kind: "remove", key: "mcpServers.ownmcp", after: "Start again." } as const;
    const unsure = (left: string) => `OwnMCP ended every connection it set up for Claude. Check the settings of Claude. ${left} If it names another profile, Claude may still have access.`;
    expect([
      undoReport({ state: "client_managed", destination, reason: "extension", step: { ...step, key: "OwnMCP" }, alsoLeft: "changed" }, { client: "claude-desktop" }),
      undoReport({ state: "client_managed", destination, reason: "shared_file", step, alsoLeft: "unreadable" }, { client: "claude-desktop" }),
      undoReport({ state: "unresolved", operation: "o", destination, observed: "own_fingerprint", step, alsoLeft: "changed" }, { client: "claude-desktop" }),
    ]).toEqual([
      `${unsure("The entry for OwnMCP was changed, so OwnMCP left it as it is.")} It still has the extension OwnMCP in ${destination}.\n\nTo remove it, open Settings in Claude, then "Desktop app", select "Manage" next to "Extensions" and uninstall OwnMCP.`,
      `${unsure("OwnMCP cannot read them, so the entry for OwnMCP may still be there.")} Its settings still have the entry for OwnMCP.\n\nRemove mcpServers.ownmcp from ${destination}.\n\nStart again.`,
      `${unsure("The entry for OwnMCP was changed, so OwnMCP left it as it is.")}\n\nThe last change of ${destination} did not finish. The file has the entry for OwnMCP.\n\nRun the same command again.`,
    ]);
  });

  test("gives a step for each place that still has our entry", () => {
    const step = { kind: "remove", key: "mcpServers.ownmcp", after: "Start again." } as const;
    const moved = { destination: "/home/ada/.config/codex/config.toml", reason: "shared_file", step: { ...step, command: ["codex", "mcp", "remove", "ownmcp"] } } as const;
    const extension = { destination: "/home/ada/ownmcp/manifest.json", reason: "extension", step: { ...step, key: "OwnMCP" } } as const;
    expect(undoReport({ state: "client_managed", destination, reason: "shared_file", step, alsoThere: [moved, extension] }, { client: "claude-desktop" }).split("\n\n")).toEqual([
      "Claude is disconnected from OwnMCP. Its settings still have the entry for OwnMCP.",
      `Remove mcpServers.ownmcp from ${destination}.`,
      `There is an entry for OwnMCP in ${moved.destination} too.`,
      "Run this command:",
      "  codex mcp remove ownmcp",
      `Claude also has the extension OwnMCP in ${extension.destination}. To remove it, open Settings in Claude, then "Desktop app", select "Manage" next to "Extensions" and uninstall OwnMCP.`,
      "Start again.",
    ]);
    const text = `There is an entry for OwnMCP in ${moved.destination} too.\n\nRun this command:\n\n  codex mcp remove ownmcp`;
    const ways = [{ state: "client_managed", reason: "extension" }, ...(["own_fingerprint", "foreign_entry"] as const).map((observed) => ({ state: "unresolved", operation: "o", observed }) as const)] as const;
    expect(ways.map((way) => undoReport({ ...way, destination, step, alsoThere: [moved] }, { client: "claude-desktop" }).endsWith(`\n\n${text}`))).toEqual([true, true, true]);
  });

  test("a disconnect of several assistants names every place where one of them still has its entry", () => {
    const otherEntries = [
      { client: "claude-desktop", entry: "extension", destination: "/roaming/ownmcp/manifest.json" },
      { client: "claude-desktop", entry: "extension", destination: "/local/ownmcp/manifest.json" },
      { client: "codex-cli", entry: "left", destination: "/home/a/.codex/config.toml" },
      { client: "codex-cli", entry: "changed" },
      { client: "codex-cli", entry: "changed" },
      { client: "grok-build", entry: "changed" },
      { client: "grok-terminal", entry: "changed" },
    ] as const;
    const uninstall = 'To remove it, open Settings in Claude, then "Desktop app", select "Manage" next to "Extensions" and uninstall OwnMCP.';
    const changed = (name: string) => `OwnMCP left an entry in the settings of ${name} as it is, because it was changed or names another profile. Check the settings of ${name}. ${name} may still have access.`;
    expect(undoReport({ state: "removed", destination, alsoDisconnected: ["claude-desktop", "codex-cli"], otherEntries }, { client: "claude-code" }).split("\n\n").slice(1)).toEqual([
      "Claude used the same profile, so it is disconnected too.",
      "Codex used the same profile, and the access of that profile ended.",
      `Claude still has the extension OwnMCP in /roaming/ownmcp/manifest.json. ${uninstall}`,
      `Claude still has the extension OwnMCP in /local/ownmcp/manifest.json. ${uninstall}`,
      "The settings of Codex still have an entry for OwnMCP in /home/a/.codex/config.toml. Remove it there.",
      changed("Codex"),
      changed("Grok Build"),
      changed("Grok Build"),
    ]);
  });

  test("promises no end of all access when nobody can tell which profile the entry names", () => {
    const step = { kind: "remove", key: "mcpServers.ownmcp", after: "Start again." } as const;
    const unread = "OwnMCP ended every connection it set up for Claude Code. Check the settings of Claude Code. OwnMCP cannot read them, so the entry for OwnMCP may still be there. If it names another profile, Claude Code may still have access.";
    expect([
      undoReport({ state: "entry_left", reason: "unreadable" }, { client: "claude-code" }),
      undoReport({ state: "unresolved", operation: "o", destination, observed: "unreadable", step }, { client: "claude-code" }),
      undoReport({ state: "unresolved", operation: "o", destination, observed: "foreign_entry", step }, { client: "claude-code" }),
      undoReport({ state: "unresolved", operation: "o", destination, observed: "own_fingerprint", step }, { client: "claude-code" }),
      undoReport({ state: "entry_left", reason: "failed" }, { client: "claude-code" }),
    ]).toEqual([
      unread,
      `${unread}\n\nOwnMCP cannot read ${destination} any more. Repair it in an editor, then run the same command again.`,
      `OwnMCP ended every connection it set up for Claude Code. Check the settings of Claude Code. The settings of Claude Code have another entry with the name ownmcp. OwnMCP left it as it is. If it starts OwnMCP with another profile, Claude Code may still have access.\n\nThe last change of ${destination} did not finish. The file has another entry with the name ownmcp.\n\nRun the same command again.`,
      `Claude Code is disconnected from OwnMCP.\n\nThe last change of ${destination} did not finish. The file has the entry for OwnMCP.\n\nRun the same command again.`,
      "Claude Code is disconnected from OwnMCP. OwnMCP could not remove the entry from its settings. Run the same command again to remove it.",
    ]);
  });

  test("a disconnect of several assistants names those without an entry, and tells the person where one is left", () => {
    const otherEntries = [
      { client: "codex-cli", entry: "gone", destination: "/home/a/.codex/config.toml" },
      { client: "grok-build", entry: "left", destination: "/home/a/.grok/config.toml", changed: ["other"] },
      { client: "claude-desktop", entry: "extension" },
      { client: "grok-terminal", entry: "changed" },
      { client: "other", entry: "unsure" },
    ] as const;
    expect(undoReport({ state: "removed", destination, alsoDisconnected: otherEntries.map(({ client }) => client), otherEntries }, { client: "claude-code" }).split("\n\n")).toEqual([
      `Claude Code is disconnected from OwnMCP. The entry for OwnMCP is gone from ${destination}.`,
      "Codex used the same profile, so it is disconnected too.",
      "Grok Build used the same profile, so it is disconnected too.",
      "Claude used the same profile, so it is disconnected too.",
      "Grok Build used the same profile, and the access of that profile ended.",
      "other used the same profile, and the access of that profile ended.",
      "The settings of Codex have no entry for OwnMCP any more.",
      "The settings of Grok Build still have an entry for OwnMCP in /home/a/.grok/config.toml. Remove it there.",
      "Something else in /home/a/.grok/config.toml changed or disappeared at the same moment: other. Check it in the file. OwnMCP keeps no copy.",
      'Claude still has the extension OwnMCP. To remove it, open Settings in Claude, then "Desktop app", select "Manage" next to "Extensions" and uninstall OwnMCP.',
      "OwnMCP left an entry in the settings of Grok Build as it is, because it was changed or names another profile. Check the settings of Grok Build. Grok Build may still have access.",
      "OwnMCP may still be in the settings of other. Check them. If they name another profile, other may still have access.",
    ]);
  });

  test("a disconnect also points at the extensions of an assistant that can have one", () => {
    const textFor = (entry: "changed" | "unsure") => undoReport({ state: "removed", destination, alsoDisconnected: ["claude-desktop"], otherEntries: [{ client: "claude-desktop", entry }] }, { client: "claude-code" }).split("\n\n").at(-1);
    expect([textFor("changed"), textFor("unsure")]).toEqual([
      "OwnMCP left an entry in the settings and extensions of Claude as it is, because it was changed or names another profile. Check the settings and extensions of Claude. Claude may still have access.",
      "OwnMCP may still be in the settings and extensions of Claude. Check them. If they name another profile, Claude may still have access.",
    ]);
  });

  test("says that access ended also when the entry stays, names each other assistant and profile that ended with it, and hints at a setup by hand", () => {
    expect(undoReport({ state: "entry_left", reason: "changed", alsoDisconnected: ["codex-cli"], closedProfile: "work", maybeByHand: "default" }, { client: "claude-code" })).toBe(
      'OwnMCP ended every connection it set up for Claude Code. Check the settings of Claude Code. The entry for OwnMCP was changed, so OwnMCP left it as it is. If it names another profile, Claude Code may still have access.\n\nCodex used the same profile, so it is disconnected too.\n\nThe settings of Claude Code named the work profile, so OwnMCP ended the access of that profile too.\n\nA program that gives the same name used the default profile in the last 30 days. It may be a second setup that was made by hand, for example in a project folder, and it may still have access. To end that access, open OwnMCP, go to Assistants, and set its accounts and "New accounts" to "No access".',
    );
  });
});

describe("what the command line says about a deletion", () => {
  test("names what is gone, what is not gone yet with its reason and what happens next, and what was not asked for", () => {
    expect(
      deletionReport({
        account: "a",
        state: "disconnected",
        classes: [
          { name: "mirror", result: "erased" },
          { name: "browser", result: "held", cause: "inUse" },
          { name: "media", result: "retained" },
        ],
      }),
    ).toBe(
      [
        "Deleted: the stored messages.",
        "Not deleted yet: the browser folder with its sign-in. Another program still uses it.",
        "OwnMCP tries again every 30 seconds and at its next start. Until then the account cannot be connected.",
        "Still on this device: media.",
      ].join("\n\n"),
    );
  });

  test("says that an account is being deleted while the keyring keeps the last key, and that a new sign-in adds a new account", () => {
    expect(
      deletionReport({
        account: "a",
        state: "deleting",
        classes: [
          { name: "browser", result: "erased" },
          { name: "mirror", result: "held", cause: "locked" },
        ],
      }),
    ).toBe(
      [
        "Deleted: the browser folder with its sign-in.",
        "Not deleted yet: the key of the stored messages. The keyring of this device is locked.",
        "The account is being deleted. OwnMCP tries again every 30 seconds and at its next start. A new sign-in adds a new account.",
      ].join("\n\n"),
    );
  });

  test.each([
    [0, undefined, "the folder /data/media/a"],
    [1, undefined, "1 saved file in /data/media/a"],
    [3, "none", "3 saved files in /data/media/a"],
    [0, "some", "other files in /data/media/a"],
    [2, "some", "2 saved files and other files in /data/media/a"],
    [2, "unknown", "2 saved files and maybe other files in /data/media/a"],
    [0, "unknown", "maybe other files in /data/media/a"],
  ] as const)("with %i saved files and others %p left, names the folder and the app that ends the deletion", (files, others, left) => {
    expect(
      deletionReport({
        account: "a",
        state: "disconnected",
        classes: [
          { name: "mirror", result: "erased" },
          { name: "browser", result: "retained" },
          { name: "file", result: "retained", folder: "/data/media/a", files, ...(others === undefined ? {} : { others }) },
        ],
      }),
    ).toBe(["Deleted: the stored messages.", "Still on this device: the browser folder with its sign-in.", `Still on this device: ${left}. The OwnMCP app ends the deletion: delete the account there, and choose whether its files go or stay.`].join("\n\n"));
  });

  test.each([
    [{ emptied: "/data/media/a" }, "Deleted: the files in /data/media/a."],
    [{ folder: "/data/media/a" }, "Still on this device: the files in /data/media/a."],
  ])("names the folder of the saved files in %j", (place, line) => {
    const classes = [{ name: "mirror", result: "erased" as const }, { name: "file", result: "erased" as const, ...place }];
    expect([deletionReport({ account: "a", state: "erased", classes }), deletionReport({ account: "a", state: "disconnected", classes })]).toEqual([
      `The account and its data are deleted from this device. A new sign-in adds a new account.\n\n${line}`,
      `Deleted: the stored messages.\n\n${line}`,
    ]);
  });

  test("says that an account without data is gone, and promises no further try where nothing is held", () => {
    expect([
      deletionReport({ account: "a", state: "erased", classes: [{ name: "browser", result: "erased" }] }),
      deletionReport({
        account: "a",
        state: "disconnected",
        classes: [
          { name: "browser", result: "erased" },
          { name: "mirror", result: "retained" },
        ],
      }),
    ]).toEqual(["The account and its data are deleted from this device. A new sign-in adds a new account.", "Deleted: the browser folder with its sign-in.\n\nStill on this device: the stored messages."]);
  });
});

describe("what the command line says about recordings", () => {
  const owners = [
    { account: "a1", bytes: 1025, opens: true },
    { site: "shop.example:8443", bytes: 0, opens: false },
  ];

  test("lists who has some, names a file that does not open, and gives the command for each kind of owner", () => {
    expect([captureReport({ deletion: null, owners }, {}), captureReport({ deletion: null, owners: [] }, {})]).toEqual([
      [
        "Recordings on this device:",
        "  a1: 2 KB\n  shop.example:8443: 0 KB, and OwnMCP cannot open its file",
        "To delete the recordings of one of them, run one of these commands with its name:",
        "  ownmcp capture delete --account ACCOUNT\n  ownmcp capture delete --site SITE",
      ].join("\n\n"),
      "This device has no recordings.",
    ]);
  });

  test("says of one recording that it is gone, or why it is not", () => {
    expect([captureReport({ deletion: { result: "erased" }, owners }, { recording: "r1" }), captureReport({ deletion: { result: "held", cause: "locked" }, owners }, { recording: "r1" })]).toEqual([
      "The recording r1 is deleted.",
      "Not deleted yet: the recording r1. The keyring of this device is locked.\n\nOwnMCP tries again every 30 seconds and at its next start.",
    ]);
  });

  test("says that they are gone and whose are left, or why they are not and that nobody has to ask again", () => {
    expect([captureReport({ deletion: { result: "erased" }, owners }, { site: "other.example" }), captureReport({ deletion: { result: "erased" }, owners: [] }, { account: "a1" }), captureReport({ deletion: { result: "held", cause: "locked" }, owners }, { account: "a1" })]).toEqual([
      "This device has no recordings of other.example.\n\nIt still has recordings of:\n\n  a1: 2 KB\n  shop.example:8443: 0 KB, and OwnMCP cannot open its file",
      "This device has no recordings of a1.",
      "Not deleted yet: the recordings of a1. The keyring of this device is locked.\n\nOwnMCP tries again every 30 seconds and at its next start.",
    ]);
  });
});

test("the command line names each site with its id, says which one needs no sign-in, and prints no logo", () => {
  const logo = "<svg/>";
  expect(integrationReport({ integrations: [{ integration: "maple", label: "Maple", logo, auth: "browserSession" }, { integration: "site-open", label: "Fixture site open", logo, auth: "anonymous" }] })).toBe("This version of OwnMCP has these sites:\n\n  Maple (maple)\n  Fixture site open (site-open), needs no sign-in");
});

test("the command line says which site signs in in steps", () => {
  expect(integrationReport({ integrations: [{ integration: "chat", label: "Fixture chat", logo: "<svg/>", auth: "steps" }] })).toBe("This version of OwnMCP has these sites:\n\n  Fixture chat (chat), sign-in in steps");
});

test("the list of sites names each newer version that waits and the command that installs it", () => {
  const logo = "<svg/>";
  expect(integrationReport({ integrations: [{ integration: "maple", label: "Maple", logo, auth: "browserSession", newerVersion: "1.0.1" }, { integration: "oak", label: "Oak", logo, auth: "browserSession" }] })).toBe("This version of OwnMCP has these sites:\n\n  Maple (maple), version 1.0.1 waits\n  Oak (oak)\n\nTo install what waits, run ownmcp integration refresh.");
});

const named = Schema.decodeSync(Unlisted);

describe("what the command line says about a missing store", () => {
  const lost = ["sent_record", "used_limits", "site_waits", "repeat_guard", "stored_answers"] as const;
  const until = (text: string) => DateTime.makeUnsafe(text);
  const usedLimits = [
    { account: "a1", integration: "site", key: "class", name: "message", label: "message", window: "utcWeek", until: until("2026-12-14T00:00:00.000Z") },
    { account: "a1", integration: "site", key: "day", name: null, label: null, window: "day", until: until("2026-12-10T10:00:30.000Z") },
  ] as const;

  test("names what a new journal loses, that a message can be sent a second time, and until when each limit is used up, before anything is created", () => {
    expect(renewalReport({ renewed: null, missing: [{ store: "journal", state: "missing", file: "/home/ada/OwnMCP files/dispatch.sqlite", restartFirst: false, canRenew: true, lost }], usedLimits })).toBe(
      [
        "The file /home/ada/OwnMCP files/dispatch.sqlite is missing. If you moved it, put it back, then quit OwnMCP and open it again. Everything below is then kept. Do not use an older backup: it does not know what OwnMCP sent after it, so a message could be sent a second time.",
        "",
        "  The record of what was sent. A message that was already sent can be sent a second time once the limits are free again.",
        "  The count of used limits. Every limit then counts as used up until it resets, and nothing is sent in the first hour.",
        "    site (a1): message until 2026-12-14 00:00 UTC, all actions together until 2026-12-10 10:01 UTC",
        "  How long a site asked OwnMCP to wait.",
        "  The guard against sending the same content again within 10 minutes.",
        "  All stored answers. OwnMCP reads them from the site again.",
        "",
        "To start a new one without these:",
        "",
        "Run this command:",
        "",
        "  ownmcp storage renew --store journal",
        "",
        "Nothing was changed.",
      ].join("\n"),
    );
  });

  test("names what a new store of the registrations loses, and why an older backup is no way back", () => {
    expect(renewalReport({ renewed: null, missing: [{ store: "registrations", state: "missing", file: "/data/registrations.sqlite", restartFirst: false, canRenew: true, lost: ["assistant_sign_ins", "assistant_rights"] }], usedLimits: [] })).toBe(
      [
        "The file /data/registrations.sqlite is missing. If you moved it, put it back, then quit OwnMCP and open it again. Everything below is then kept. Do not use an older backup: an assistant that you removed after it would have its access back.",
        "",
        "  The sign-in of each assistant on the private network. Each of them has to sign in again.",
        "  What each of these assistants may do. After its new sign-in, it can read and write with every account until you change that.",
        "",
        "To start a new one without these:",
        "",
        "Run this command:",
        "",
        "  ownmcp storage renew --store registrations",
        "",
        "Nothing was changed.",
      ].join("\n"),
    );
    expect(renewalReport({ renewed: "registrations", missing: [], usedLimits: [] })).toBe("OwnMCP started a new file storage/registrations.sqlite.");
  });

  test("sends a person to a restart for a file that went missing while OwnMCP ran, and gives no command for the register", () => {
    const text = renewalReport({ renewed: null, missing: [{ store: "settings", state: "missing", file: "/data/settings.sqlite", restartFirst: true, canRenew: false, lost: ["own_limits"] }, { store: "accounts", state: "missing", file: "/data/fence.db", restartFirst: false, canRenew: false, lost: ["sign_ins"] }], usedLimits: [] });
    expect({ restart: text.includes("quit OwnMCP and open it again first"), commands: text.match(/ownmcp storage renew --store \w+/gu) }).toEqual({ restart: true, commands: ["ownmcp storage renew --store settings"] });
  });

  test("tells a lost key and a damaged file from a missing one, says where the old file stays, and gives no command for a key that is broken", () => {
    const reported = (state: "key_missing" | "unreadable", canRenew: boolean) => renewalReport({ renewed: null, missing: [{ store: "settings", state, file: "/data/settings.sqlite", restartFirst: false, canRenew, lost: ["own_limits"] }], usedLimits: [] });
    const texts = [reported("key_missing", true), reported("unreadable", true), reported("unreadable", false)];
    expect(texts.map((text) => ({ first: text.split("\n")[0], kept: text.includes(".lost"), command: text.includes("storage renew") }))).toEqual([
      { first: "The key for the file /data/settings.sqlite is no longer on this device, so OwnMCP cannot open the file.", kept: true, command: true },
      { first: "The file /data/settings.sqlite is damaged, or its key does not fit, so OwnMCP cannot open it.", kept: true, command: true },
      { first: "The file /data/settings.sqlite is damaged, or its key does not fit, so OwnMCP cannot open it.", kept: false, command: false },
    ]);
  });

  test("shows a store and its content by the names a newer version gave them", () => {
    const text = renewalReport({ renewed: named("drafts"), missing: [{ store: named("notes"), state: "missing", file: "/data/notes.sqlite", restartFirst: false, canRenew: true, lost: [named("note_texts")] }], usedLimits: [] });
    expect(text).toStartWith("OwnMCP started a new file for drafts.\n");
    for (const part of ["The file /data/notes.sqlite is missing. If you moved it or have a backup, put it back,", "Data that this version of OwnMCP has no words for: note_texts.", "This version of OwnMCP cannot start a new one. Update OwnMCP, then open it again."]) expect(text).toContain(part);
    expect(text).not.toContain("ownmcp storage renew");
  });

  test("says that nothing is missing, and until when the limits of a new journal are used up", () => {
    expect([renewalReport({ renewed: null, missing: [], usedLimits: [] }), renewalReport({ renewed: "journal", missing: [], usedLimits: usedLimits.slice(0, 1) })]).toEqual([
      "No file of OwnMCP is missing or unreadable. Nothing was changed. If you just put a file back, quit OwnMCP and open it again.",
      "OwnMCP started a new file storage/dispatch.sqlite.\n\nThese limits count as used up:\n\n  site (a1): message until 2026-12-14 00:00 UTC",
    ]);
  });
});
