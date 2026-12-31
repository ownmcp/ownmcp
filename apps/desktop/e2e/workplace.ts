import type { MockedShell } from "./ipc.ts";

export const workplace: Pick<MockedShell, "access" | "tools" | "results" | "profiles"> = {
  access: {
    grant: {
      principal: { entry: "stdio", profile: "claude-desktop" },
      selection: { kind: "allAccounts", defaultLevel: "readWrite" },
      newTools: "level",
      known: [],
      entries: [{ kind: "account", account: "alex-morgan-consulting", integration: "linkedin", level: "read", exceptions: ["send_message"] }],
    },
    revision: "r1",
    desktop: null,
    accounts: [
      { selector: "alex-morgan", label: "alex-morgan", integration: "linkedin", state: "active" },
      { selector: "alex-morgan-consulting", label: "alex-morgan-consulting", integration: "linkedin", state: "active" },
    ],
    integrations: {
      linkedin: {
        label: "LinkedIn",
        logo: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 8a6 6 0 0 1 6 6v7h-4v-7a2 2 0 0 0-2-2 2 2 0 0 0-2 2v7h-4v-7a6 6 0 0 1 6-6z"/><rect width="4" height="12" x="2" y="9"/><circle cx="4" cy="4" r="2"/></svg>',
        actions: [
          { name: "read_inbox", effect: "read", origins: ["https://www.linkedin.com"], group: "Messages", entities: [{ id: "conversation", label: "Conversations" }] },
          { name: "send_message", effect: "write", origins: ["https://www.linkedin.com"], group: "Messages", entities: [{ id: "message", label: "Messages" }] },
        ],
      },
    },
  },
  tools: [
    {
      name: "search_people",
      integration: "linkedin",
      description: "Finds people by name, company or title.",
      effect: "read",
      input: { type: "object", properties: { keywords: { type: "string" }, location: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 50 } }, additionalProperties: false },
    },
    {
      name: "send_message",
      integration: "linkedin",
      description: "Sends a message to a conversation.",
      effect: "write",
      input: { type: "object", properties: { conversation: { type: "string" }, text: { type: "string", minLength: 1 } }, required: ["conversation", "text"], additionalProperties: false },
    },
  ],
  results: {
    search_people: {
      people: [
        { name: "Dana Whitfield", headline: "Product Designer at Northwind Labs, Berlin" },
        { name: "Priya Raman", headline: "Senior Product Designer at Fabrikam Mobility, Berlin" },
      ],
    },
    send_message: { id: "c-1-m2" },
  },
  profiles: [{ id: "claude-desktop", label: "Claude Desktop", desktopControl: false }],
};
