import { Schema } from "effect";

export const Turn = Schema.Number.pipe(Schema.brand("Turn"));

export type Turn = typeof Turn.Type;

export const firstTurn = Turn.make(0);

let last = firstTurn;

export const nextTurn = () => (last = Turn.make(last + 1));
