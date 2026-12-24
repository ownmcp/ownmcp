import { Schema } from "effect";
import { CheckedSignal } from "./clients.ts";
import document from "./signals.json" with { type: "json" };

export const checkedSignals = Schema.decodeUnknownSync(Schema.Array(CheckedSignal))(document);
