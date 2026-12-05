import { VERSION, createEmbeddedTzdbEngine, fromUTC, interpretLocal, setEngine } from "clockworktz"
import { tzdb } from "clockworktz/tzdb"
import { DateTime, Duration, Result } from "effect"
import { Headers } from "effect/http"
import effect from "effect/package.json"

type Change = [second: number, before: number, after: number]
type OffsetTable = { initial: number; changes: Change[] }
type Reference = {
  zones: Record<string, OffsetTable & { seams: number[] }>
  links: Record<string, string>
  old: Record<string, OffsetTable>
}

class Check {
  assertions = 0
  failures = 0
  first: { where: string; expected: unknown; actual: unknown }[] = []

  expect(where: string, expected: unknown, actual: unknown) {
    this.assertions++
    if (JSON.stringify(expected) !== JSON.stringify(actual)) {
      this.failures++
      if (this.first.length < 5) this.first.push({ where, expected, actual })
    }
  }

  report(name: string, details = {}) {
    console.log(JSON.stringify({ name, verdict: this.failures ? "fail" : "pass", ...this, ...details }))
    return this.failures
  }
}

const root = process.argv[2]
const reference: Reference = await Bun.file(`${root}/reference.json`).json()
const oldData: unknown = await Bun.file(`${root}/tzdb-2026a.json`).json()
const year = (number: number) => Date.UTC(number, 0, 1)
const day = 86_400_000
const cycle = 146_097 * day
const clip = 8_640_000_000_000_000

let hostLookupCalls = 0
function blocked() {
  hostLookupCalls++
  throw new Error("Host time-zone lookup is disabled")
}
Object.defineProperty(Intl, "DateTimeFormat", { value: blocked })
Object.defineProperty(Intl, "supportedValuesOf", { value: blocked })
Object.defineProperty(globalThis, "Temporal", { get: blocked })
Object.defineProperty(Date.prototype, "getTimezoneOffset", { value: blocked })

const engine = createEmbeddedTzdbEngine(tzdb)
setEngine(engine)
const offset = (zone: string, at: number) => engine.getZoneInfo(at, zone).offsetSeconds

function referenceOffset(table: OffsetTable, at: number) {
  const { changes, initial } = table
  let low = 0
  let high = changes.length
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (changes[mid][0] * 1000 <= at) low = mid + 1
    else high = mid
  }
  return low ? changes[low - 1][2] : initial
}

console.log(JSON.stringify({
  name: "environment",
  platform: process.platform,
  arch: process.arch,
  executable: process.execPath,
  bun: Bun.version,
  clockworktz: VERSION,
  effect: effect.version,
  tzdb: engine.getVersion(),
  hostTZ: process.env.TZ,
}))

const names = new Check()
const versions = new Check()
versions.expect("Bun", "1.4.5", Bun.version)
versions.expect("clockworktz", "1.0.2", VERSION)
versions.expect("Effect", "4.2.0", effect.version)
versions.expect("2026f", "2026f", engine.getVersion())
const zones = Object.keys(reference.zones)
const links = Object.keys(reference.links)
const requiredNames = [...zones, ...links].sort()
const bundledNames = [...Object.keys(tzdb.zones), ...Object.keys(tzdb.links)].sort()
const missingNames = requiredNames.filter(name => !bundledNames.includes(name))
const extraNames = bundledNames.filter(name => !requiredNames.includes(name))
names.expect("required count", 597, bundledNames.length)
names.expect("missing names", [], missingNames)
names.expect("extra names", [], extraNames)
names.expect("Factory valid", false, engine.isValidTimeZone("Factory"))
for (const zone of requiredNames) names.expect(zone, true, engine.isValidTimeZone(zone))
const targets = new Check()
const pickerNames = new Set(engine.listZoneIds())
for (const alias of links) {
  targets.expect(`${alias} data target`, reference.links[alias], tzdb.links[alias])
  targets.expect(`${alias} canonicalize`, pickerNames.has(alias) ? alias : reference.links[alias], engine.canonicalize(alias))
}

const namedZones = [
  "America/Vancouver", "America/Havana", "Asia/Calcutta", "US/Eastern", "US/Central",
  "US/Mountain", "US/Pacific", "Etc/GMT+5",
]
const fixtures = Object.fromEntries(namedZones.map(zone => [zone, {
  target: reference.links[zone] ?? zone,
  initial: 0,
  historicalChanges: 0,
  footerChanges: 0,
  failures: 0,
}]))
const windows = [
  { label: "1800–2099", start: year(1800), end: year(2100) },
  { label: "400-year footer cycle", start: year(2100), end: year(2500) },
  { label: "2500", start: year(2500), end: year(2501) },
  { label: "2900", start: year(2900), end: year(2901) },
].map(window => ({
  ...window,
  initial: new Check(),
  ordered: new Check(),
  lookups: new Check(),
  expectedChanges: 0,
  actualChanges: 0,
}))
const seams = new Check()
let explicitSeams = 0
const outsideRange = new Check()
const range = new Check()
const boundaryMs = [-clip, -clip + 1, clip - 1, clip]
const boundaryObservations = []
for (const zone of requiredNames) {
  const table = reference.zones[reference.links[zone] ?? zone]
  const fixture = fixtures[zone]
  for (const window of windows) {
    const { start, end, initial, ordered, lookups } = window
    const before = initial.failures + ordered.failures + lookups.failures
    const firstOffset = offset(zone, start)
    initial.expect(zone, referenceOffset(table, start), firstOffset)
    const expected = table.changes.filter(([at]) => start <= at * 1000 && at * 1000 < end)
    const actual = engine.getTransitions(zone, start, end)
      .filter(change => change.before.offsetSeconds !== change.after.offsetSeconds)
      .map(({ at, before, after }): Change => [at / 1000, before.offsetSeconds, after.offsetSeconds])
    window.expectedChanges += expected.length
    window.actualChanges += actual.length
    const index = expected.findIndex((change, i) => JSON.stringify(change) !== JSON.stringify(actual[i]))
    const mismatch = index < 0 ? Math.min(expected.length, actual.length) : index
    ordered.expect(zone, [expected.length, expected[mismatch]], [actual.length, actual[mismatch]])
    const instants = new Set([...expected, ...actual].map(([at]) => at * 1000))
    for (const at of instants) {
      for (const ms of [at - 1, at, at + 1]) {
        lookups.expect(`${zone} ${ms}`, referenceOffset(table, ms), offset(zone, ms))
      }
    }
    if (fixture) {
      fixture.failures += initial.failures + ordered.failures + lookups.failures - before
      if (window === windows[0]) {
        fixture.initial = firstOffset
        fixture.historicalChanges = actual.length
      }
      if (window === windows[1]) fixture.footerChanges = actual.length
    }
  }
  explicitSeams += table.seams.length
  for (const at of [...table.seams.map(second => second * 1000), year(2100), year(2500)]) {
    for (const ms of [at - 1, at, at + 1]) {
      const before = seams.failures
      seams.expect(`${zone} ${ms}`, referenceOffset(table, ms), offset(zone, ms))
      if (fixture) fixture.failures += seams.failures - before
    }
  }
  for (const at of boundaryMs) {
    const representative = at > 0 ? year(2100) + ((at - year(2100)) % cycle) : at
    range.expect(`${zone} ${at}`, referenceOffset(table, representative), offset(zone, at))
  }
}

for (const zone of ["Etc/UTC", "Europe/Berlin", "Australia/Lord_Howe", "Pacific/Apia"]) {
  for (const at of [-clip - 1, -clip, clip, clip + 1]) {
    let publicResult: string
    try {
      publicResult = fromUTC(at, zone).utc
    } catch (error) {
      publicResult = error instanceof Error ? error.name : String(error)
    }
    if (Math.abs(at) > clip) outsideRange.expect(`${zone} ${at} public fromUTC rejects`, "TimezoneError", publicResult)
    boundaryObservations.push({ zone, at, rawOffset: offset(zone, at), publicResult })
  }
}

const berlin = new Check()
const berlinAt = Date.UTC(2027, 2, 28)
const gapStart = berlinAt + 2 * 3_600_000
const gapEnd = gapStart + 3_600_000
const berlinTable = reference.zones["Europe/Berlin"]
let berlinMinutes = 0
let referenceMinutes = 0
for (let at = berlinAt - 3_600_000; at < berlinAt + 4 * 3_600_000; at += 60_000) {
  const wall = at + offset("Europe/Berlin", at) * 1000
  const referenceWall = at + referenceOffset(berlinTable, at) * 1000
  if (wall >= gapStart && wall < gapEnd) berlinMinutes++
  if (referenceWall >= gapStart && referenceWall < gapEnd) referenceMinutes++
}
berlin.expect("Berlin open minutes", 0, berlinMinutes)
berlin.expect("IANA open minutes", 0, referenceMinutes)
const gap = engine.getTransitions("Europe/Berlin", berlinAt, berlinAt + day)
  .map(({ at, before, after }) => [new Date(at).toISOString(), before.offsetSeconds, after.offsetSeconds])
berlin.expect("Berlin gap transition", [["2027-03-28T01:00:00.000Z", 3600, 7200]], gap)

const swap = new Check()
const vancouver = "America/Vancouver"
const havana = "America/Havana"
const wall = "2027-01-15T09:00:00"
const havanaInstant = Date.UTC(2026, 10, 2, 12)
const candidateNew = { vancouver: interpretLocal(wall, vancouver).utc, havana: offset(havana, havanaInstant) }
engine.loadTzdbData(oldData)
const candidateOld = { vancouver: interpretLocal(wall, vancouver).utc, havana: offset(havana, havanaInstant) }
swap.expect("2026a version", "2026a", engine.getVersion())
engine.loadTzdbData(tzdb)
const reloaded = { vancouver: interpretLocal(wall, vancouver).utc, havana: offset(havana, havanaInstant) }
swap.expect("reloaded version", "2026f", engine.getVersion())
swap.expect("reloaded values", candidateNew, reloaded)
const vancouverWall = Date.UTC(2027, 0, 15, 9)
const expectedOld = {
  vancouver: "2027-01-15T17:00:00.000Z",
  havana: referenceOffset(reference.old[havana], havanaInstant),
}
const expectedNew = {
  vancouver: "2027-01-15T16:00:00.000Z",
  havana: referenceOffset(reference.zones[havana], havanaInstant),
}
for (const [expected, table, actual] of [
  [expectedOld, reference.old[vancouver], candidateOld],
  [expectedNew, reference.zones[vancouver], candidateNew],
] as const) {
  const at = Date.parse(expected.vancouver)
  swap.expect("Vancouver IANA local round trip", vancouverWall, at + referenceOffset(table, at) * 1000)
  swap.expect("fixture", expected, actual)
}

const retry = new Check()
const rfc850 = new Check()
const waits = []
for (const [header, receipt, expected, check] of [
  ["120", "2010-01-01T00:00:00Z", 120_000, retry],
  ["Sun, 06 Nov 1994 08:49:37 GMT", "1994-11-06T08:49:00Z", 37_000, retry],
  ["Sunday, 06-Nov-94 08:49:37 GMT", "1994-11-06T08:49:00Z", 37_000, retry],
  ["Sun Nov  6 08:49:37 1994", "1994-11-06T08:49:00Z", 37_000, retry],
  ["Wednesday, 01-Jan-69 00:00:00 GMT", "2010-01-01T00:00:00Z", 0, rfc850],
] as const) {
  const parsed = Headers.parseRetryAfter(header)
  const waitMs = Result.isSuccess(parsed)
    ? Duration.toMillis(Headers.retryAfterDelay(parsed.success, Date.parse(receipt)))
    : null
  const date = Result.isSuccess(parsed) && parsed.success._tag === "DateTime"
    ? new Date(DateTime.toEpochMillis(parsed.success.dateTime)).toISOString()
    : null
  check.expect(header, expected, waitMs)
  waits.push({ header, receipt, waitMs, date })
}

const host = new Check()
host.expect("host lookup calls", 0, hostLookupCalls)
const counts = { zones: zones.length, links: links.length, bundledNames: bundledNames.length, pickerNames: pickerNames.size }
let failures = versions.report("pinned runtime") + names.report("name inventory", counts)
failures += targets.report("link targets")
for (const { label, initial, ordered, lookups, expectedChanges, actualChanges } of windows) {
  failures += initial.report(`${label} initial offsets`)
  failures += ordered.report(`${label} ordered changes`, { expectedChanges, actualChanges })
  failures += lookups.report(`${label} direct lookups`)
}
failures += seams.report("table-to-footer and cycle seams", { explicitSeams, cycleSeams: 2 * requiredNames.length })
console.log(JSON.stringify({ name: "named zone fixtures", fixtures }))
failures += berlin.report("Berlin spring gap", { berlinMinutes, referenceMinutes, gap })
failures += swap.report("data-only 2026a to 2026f", { candidateOld, candidateNew, reloaded })
failures += range.report("numeric reader TimeClip boundary", { boundaryMs, boundaryObservations })
failures += outsideRange.report("public fromUTC outside TimeClip")
failures += retry.report("Retry-After whole seconds and three date formats", { waits: waits.slice(0, 4) })
failures += rfc850.report("Retry-After RFC 850 receipt pivot", { waits: waits.slice(4) })
failures += host.report("host lookup disabled")
console.log(JSON.stringify({ name: "summary", failures }))
process.exitCode = failures ? 1 : 0
