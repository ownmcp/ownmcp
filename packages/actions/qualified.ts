import { Schema } from "effect";
import { QualifiedOperation } from "./clients.ts";
import document from "./qualified.json" with { type: "json" };

export const qualifiedOperations = Schema.decodeUnknownSync(Schema.Array(QualifiedOperation))(document);
