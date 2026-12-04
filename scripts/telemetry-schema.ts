import { voluntaryCountJsonSchema } from "../packages/contracts/voluntary-count.ts";

export const telemetrySchemaFile = new URL("../telemetry/schema.json", import.meta.url);

export const renderTelemetrySchema = () => `${JSON.stringify(voluntaryCountJsonSchema(), null, 2)}\n`;

if (import.meta.main) await Bun.write(telemetrySchemaFile, renderTelemetrySchema());
