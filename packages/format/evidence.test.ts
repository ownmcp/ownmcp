import { describe, expect, test } from "bun:test";
import type { Evidence } from "./document.ts";
import { advance, type Page, type Sequence } from "./evidence.ts";

const evidence: Evidence = { scope: "account", filter: [], order: "listed", identity: "id", covered: ["id"], end: "#/end" };

const page = (overrides: Partial<Page>): Page => ({
  operation: "listConversations",
  evidence,
  binding: { account: "a", device: "d", generation: 1 },
  consumed: undefined,
  issued: undefined,
  filter: {},
  epoch: undefined,
  identities: [],
  covered: true,
  end: false,
  ...overrides,
});

const traversal = (last: Partial<Page>) => {
  const sequences = new Map<string, Sequence>();
  const first = advance(sequences, page({ issued: "p2", identities: ["c1"] }));
  const closed = advance(sequences, page({ consumed: "p2", identities: ["c2"], end: true, ...last }));
  return [first, closed?.identities];
};

describe("advance", () => {
  test("certifies a closed pass only for the operation, account, device and generation that started it", () => {
    expect({
      same: traversal({}),
      operation: traversal({ operation: "listMessages" }),
      account: traversal({ binding: { account: "b", device: "d", generation: 1 } }),
      device: traversal({ binding: { account: "a", device: "e", generation: 1 } }),
      generation: traversal({ binding: { account: "a", device: "d", generation: 2 } }),
    }).toEqual({
      same: [undefined, ["c1", "c2"]],
      operation: [undefined, undefined],
      account: [undefined, undefined],
      device: [undefined, undefined],
      generation: [undefined, undefined],
    });
  });
});
