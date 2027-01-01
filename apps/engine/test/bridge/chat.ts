import type { Bridge } from "@ownmcp.dev/bridge-sdk";
import { Schema } from "effect";
import { chatBridge } from "../../../../fixtures/chat/bridge.ts";
import { ShownHistory } from "../../src/bridge/host.ts";
import type { BridgeIntegration, BridgeReadTool, BridgeTool, BridgeWriteTool } from "../../src/bridge/provider.ts";

export const chat = "chat";

export const room = "room";

const Room = Schema.Struct({ room: Schema.String });

const Post = Schema.Struct({ room: Schema.String, text: Schema.String });

const reads = { readOnlyHint: true, openWorldHint: true } as const;

const writes = { readOnlyHint: false, destructiveHint: true, openWorldHint: true } as const;

export const readRoom: BridgeReadTool = {
  definition: { name: "read_room", description: "Reads the last messages of a room.", input: Room, output: ShownHistory, annotations: reads },
  entities: [{ id: "message" }],
  read: { operation: "history", input: (content) => ({ thread: content["room"] ?? null, direction: "backward", limit: 20 }) },
};

export const listRooms: BridgeReadTool = {
  definition: { name: "list_rooms", description: "Lists the rooms.", input: Schema.Record(Schema.String, Schema.Never), output: Schema.Struct({ rooms: Schema.Array(Schema.String) }), annotations: reads },
  entities: [{ id: "room" }],
  read: { operation: "list_rooms", input: () => ({}) },
};

export const postToRoom: BridgeWriteTool = {
  definition: { name: "post_to_room", description: "Posts a message to a room.", input: Post, annotations: writes },
  entities: [],
  write: { operation: "post", input: (content) => ({ thread: content["room"] ?? null, content: { text: content["text"] ?? null } }) },
};

export const postInKnownRoom: BridgeWriteTool = {
  ...postToRoom,
  before: { operation: "getThread", input: (content) => ({ thread: content["room"] ?? null }) },
  after: { operation: "fetchMessage", input: (content) => ({ thread: content["room"] ?? null, messageId: "m-1" }) },
};

const cost = (route: string) => ({ class: "message", route, weight: 1 });

export const chatWith = (tools: ReadonlyArray<BridgeTool> = [readRoom, listRooms, postToRoom], bridge: Pick<Bridge, "capabilities"> = chatBridge): BridgeIntegration => ({
  id: chat,
  name: "Fixture chat",
  logo: "<svg/>",
  bridge,
  limits: { classes: { message: { window: "utcDay", recommended: 50, maximum: 100 } }, routes: { read: { perMinute: 10 }, send: { perMinute: 10 } }, accountPerDay: 100 },
  costs: { history: cost("read"), getThread: cost("read"), fetchMessage: cost("read"), list_rooms: cost("read"), findPost: cost("read"), post: cost("send") },
  tools,
});
