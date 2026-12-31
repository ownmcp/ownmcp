import "./bun-version.ts";
import path from "node:path";
import { checkDeclarations, describeViolation, writeFlag } from "./check-boundaries.ts";

const violations = await checkDeclarations(process.cwd(), {
  reports: { directory: path.join(import.meta.dir, "fixtures", "api-reports"), write: process.argv.includes(writeFlag) },
});
for (const violation of violations) console.error(describeViolation(violation));
process.exitCode = violations.length === 0 ? 0 : 1;
