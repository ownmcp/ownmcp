import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { openFields } from "../apps/engine/test/bridge/own-writes.ts";
import { BridgeEvent } from "../packages/bridge-sdk/connect.ts";
import { type Answer, axes, contractLines, fields, unjudgedLines } from "./bridge-conformance-fields.ts";
import { notTold, rightCells, wrongCells } from "./bridge-conformance-mixups.ts";
import { casesFolder, contractFile, readSuites, sampleOf } from "./bridge-conformance.ts";

const sample = sampleOf(readSuites(casesFolder).filter(({ platform }) => platform === "LINE"));

const answers: ReadonlyArray<readonly [name: string, answer: Answer]> = [...Object.entries<Answer>(fields), ...Object.entries(axes)];

const contract = readFileSync(contractFile, "utf8");

describe("the list of the fields", () => {
  test("names a line of the contract for all that it leaves free", () => {
    expect(Object.values(contractLines).filter((line) => !contract.includes(line))).toEqual([]);
  });

  test("has a wrong bridge for each field that it does not leave open", () => {
    const bridges = [...new Set(wrongCells(sample).map(({ bridge }) => bridge))];
    const hidden = answers.filter(([name, answer]) => ("wrong" in answer && !bridges.some((bridge) => bridge.startsWith(`gives ${name} the wrong value`))) || ("cells" in answer && !bridges.some((bridge) => bridge.startsWith(answer.cells))));
    expect(hidden.map(([name]) => name)).toEqual([]);
  });

  test("agrees with the judge about the open fields of an own write", () => {
    const ofAWrite = ["Batch.", "MessageCreated.", "MessageEdited.", "MessageDeleted.", "PostLinked.", "PostUpdated."];
    const left = answers.filter(([name, answer]) => ofAWrite.some((start) => name.startsWith(start)) && ("free" in answer || "later" in answer)).map(([name]) => openFields.find((open) => name === open || name.startsWith(`${open}.`)) ?? name);
    expect([...new Set(left)].toSorted()).toEqual([...openFields].toSorted());
  });

  test("gives a reason for each bridge that passes", () => {
    const reasons = new Set([...wrongCells(sample), ...rightCells(sample)].flatMap(({ allowed }) => (allowed === undefined ? [] : [allowed])));
    const known: ReadonlyArray<string> = [...Object.values(contractLines), ...Object.values(notTold)];
    expect([...reasons].filter((reason) => !known.includes(reason) && !reason.startsWith("The contract has no rule for "))).toEqual([]);
  });

  test("prints each open field by its name", () => {
    const printed = unjudgedLines().join("\n");
    const open = answers.filter(([, answer]) => "later" in answer).map(([name]) => name);
    expect(open.filter((name) => !printed.includes(name))).toEqual([]);
    expect(printed).toContain("AliasFound.alias.evidence");
  });

  test("has each kind of event", () => {
    const kinds = Object.keys(BridgeEvent.cases);
    expect(kinds.filter((kind) => !answers.some(([name]) => name.startsWith(`${kind}.`)))).toEqual([]);
  });
});
