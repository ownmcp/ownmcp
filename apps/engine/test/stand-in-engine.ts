import { hostZone } from "../src/settings.ts";

console.log(JSON.stringify({ icuData: process.env["ICU_DATA"] ?? null, tz: process.env["TZ"] ?? null, zone: hostZone() }));
