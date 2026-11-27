import { usageEventJsonSchema } from "../packages/contracts/usage-event.ts";

export const telemetrySchemaFile = new URL("../telemetry/schema.json", import.meta.url);

export const renderTelemetrySchema = () => `${JSON.stringify(usageEventJsonSchema(), null, 2)}\n`;

if (import.meta.main) await Bun.write(telemetrySchemaFile, renderTelemetrySchema());
