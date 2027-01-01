import { test } from "bun:test";
import { canary, pin, seesRows, secretBytes, typesPin } from "./command-place.ts";

test("the compiled command reads a secret from standard input with the flag alone", () =>
  seesRows({
    "S15 input, pipe, LF": { step: "pin", flag: true, from: { pipe: `${canary}\n` }, exit: 0, taken: pin, left: 0 },
    "S15 input, pipe, CRLF": { step: "pin", flag: true, from: { pipe: `${canary}\r\n` }, exit: 0, taken: pin, left: 0 },
    "S15 input, pipe, none": { step: "pin", flag: true, from: { pipe: canary }, exit: 0, taken: pin, left: 0 },
    "S15 input, file, LF": { step: "pin", flag: true, from: { file: `${canary}\n` }, exit: 0, taken: pin },
    "S15 input, file, CRLF": { step: "pin", flag: true, from: { file: `${canary}\r\n` }, exit: 0, taken: pin },
    "S15 input, file, none": { step: "pin", flag: true, from: { file: canary }, exit: 0, taken: pin },
    "S15 unlock, pipe, LF": { step: "unlock", flag: true, from: { pipe: `${canary}\n` }, exit: 0, taken: pin, left: 0 },
    "S15 unlock, file, CRLF": { step: "unlock", flag: true, from: { file: `${canary}\r\n` }, exit: 0, taken: pin },
    "S15 break inside": { step: "pin", flag: true, from: { pipe: `${canary}\n${canary}\n` }, exit: 0, taken: { pin: `${canary}\n${canary}` }, left: 0 },
    "S16 empty": { step: "pin", flag: true, from: { pipe: "" }, exit: 7, left: 0 },
    "S16 break alone": { step: "pin", flag: true, from: { pipe: "\n" }, exit: 7, left: 0 },
    "S16 closed": { step: "pin", flag: true, from: "closed", exit: 7 },
    "S17": { step: "pin", flag: true, from: typesPin, exit: 0, taken: pin },
    "S18 pipe": { step: "name", flag: true, from: { pipe: `${canary}\n` }, exit: 7, left: secretBytes },
    "S18 terminal": { step: "name", flag: true, from: { keys: [["", "Ada\r"]] }, exit: 7 },
    "S20 -": { step: "pin", flag: true, input: "-", from: { pipe: "" }, exit: 2, left: 112 },
    "S20 file": { step: "pin", flag: true, input: "file", from: { pipe: `${canary}\n` }, exit: 2, left: secretBytes },
    "two fields typed": { step: "both", from: { keys: [["Address:", "ann@example.org\r"], ["Password:", `${canary}\r`]] }, exit: 0, taken: { address: "ann@example.org", password: canary } },
    "two fields piped": { step: "both", from: { pipe: `ann@example.org\n${canary}\n` }, exit: 7, left: 16 + secretBytes },
  }), 120_000);
