import { Schema } from "effect";

export const Unlisted = Schema.String.pipe(Schema.annotate({ description: "A name that a newer version of OwnMCP added" }), Schema.brand("Unlisted"));

export type Unlisted = typeof Unlisted.Type;

export const orUnlisted = <S extends Schema.Top>(listed: S) => Schema.Union([listed, Unlisted]);
