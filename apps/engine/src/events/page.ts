import { ceilings } from "@ownmcp.dev/core/dispatcher";
import { Effect } from "effect";

export type Shape<Row, Member, Envelope, Page> = {
  readonly whole: (row: Row) => Member;
  readonly marker: (row: Row) => Member;
  readonly envelope: (last: Row | undefined, next: Row | undefined) => Envelope;
  readonly page: (members: ReadonlyArray<Member>, envelope: Envelope) => Page;
};

const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

export const pageOf = <Row, Member, Envelope, Page, E, R>(pull: Effect.Effect<Row | undefined, E, R>, { whole, marker, envelope, page }: Shape<Row, Member, Envelope, Page>, limit: number = ceilings.rows) =>
  Effect.gen(function* () {
    const members: Array<Member> = [];
    const rows: Array<Row> = [];
    let bytes = 0;
    let last: Row | undefined;
    let row = yield* pull;
    while (row !== undefined && members.length < Math.min(limit, ceilings.rows)) {
      const next: Row | undefined = yield* pull;
      const room = ceilings.resultBytes - bytesOf(page([], envelope(row, next)));
      const complete = whole(row);
      const member = bytesOf(complete) <= room ? complete : marker(row);
      const added = bytesOf(member) + (members.length === 0 ? 0 : 1);
      if (members.length > 0 && bytes + added > room) break;
      members.push(member);
      rows.push(row);
      bytes += added;
      last = row;
      row = next;
    }
    const around = envelope(last, row);
    return { page: page(members, around), envelope: around, rows };
  });
