import { describe, expect, test } from "bun:test";
import { actionTitle, commonOrigin, matches, ownOrigins, touches } from "./actions.ts";
import type { IntegrationAction } from "@ownmcp.dev/contracts/grant";

const offered = (name: string, fields: Partial<IntegrationAction> = {}): IntegrationAction => ({ name, effect: "read", origins: ["https://www.linkedin.com"], entities: [], ...fields });

describe("integration actions", () => {
  test("names an action after its identifier", () => {
    expect(actionTitle("example", "send_message")).toBe("Send message");
    expect(actionTitle("example", "read_inbox")).toBe("Read inbox");
    expect(actionTitle("example", "whoami")).toBe("Whoami");
  });

  test("leaves the integration out of a title only at the start and only if a name remains", () => {
    expect(actionTitle("example", "example_list_rooms")).toBe("List rooms");
    expect(actionTitle("example", "list_example_rooms")).toBe("List example rooms");
    expect(actionTitle("example", "example_")).toBe("Example");
  });

  test("shows the labels an action touches, its identifier without a label, and Other data without an entity", () => {
    expect(touches(offered("read_inbox", { entities: [{ id: "conversation", label: "Conversations" }, { id: "draft" }] }))).toBe("Conversations, draft");
    expect(touches(offered("whoami"))).toBe("Other data");
  });

  test("matches the name, the display name and what an action touches", () => {
    const inbox = offered("read_inbox", { entities: [{ id: "conversation", label: "Conversations" }] });
    expect(matches(inbox, "inbox")).toBe(true);
    expect(matches(inbox, "Read inbox")).toBe(true);
    expect(matches(inbox, "conversations")).toBe(true);
    expect(matches(inbox, "jobs")).toBe(false);
    expect(matches(offered("whoami"), "other data")).toBe(true);
    for (const query of ["example_list_rooms", "Example list rooms", "List rooms"]) expect(matches(offered("example_list_rooms"), query)).toBe(true);
  });

  test("names the common website once and each other website on its action", () => {
    const actions = [offered("read_inbox"), offered("send_message", { origins: ["https://www.linkedin.com", "https://api.linkedin.com"] })];
    const common = commonOrigin(actions);
    expect(common).toBe("https://www.linkedin.com");
    expect(actions.map((action) => ownOrigins(action, common))).toEqual([[], ["api.linkedin.com"]]);
  });

  test("names no common website when no website has most actions", () => {
    const actions = [offered("get_conversation", { origins: ["https://app.example.com"] }), offered("send_transport", { origins: ["https://transport.example.com"] })];
    expect(commonOrigin(actions)).toBeNull();
    expect(actions.map((action) => ownOrigins(action, null))).toEqual([["app.example.com"], ["transport.example.com"]]);
  });
});
