import json
import struct
import sys
from pathlib import Path


def section(data, start, width):
    assert data[start:start + 4] == b"TZif"
    utc, std, leap, count, types, chars = struct.unpack_from(">6I", data, start + 20)
    cursor = start + 44
    size = count * (width + 1) + types * 6 + chars + leap * (width + 4) + std + utc
    return cursor, cursor + size, count, types, chars


def read_tzif(path):
    data = path.read_bytes()
    _, start, _, _, _ = section(data, 0, 4)
    cursor, end, count, types, chars = section(data, start, 8)
    times = struct.unpack_from(f">{count}q", data, cursor)
    cursor += 8 * count
    indices = data[cursor:cursor + count]
    cursor += count
    infos = [struct.unpack_from(">iBB", data, cursor + i * 6) for i in range(types)]
    cursor += 6 * types
    text = data[cursor:cursor + chars]
    infos = [(offset, dst, text[abbr:text.index(b"\0", abbr)].decode("ascii"))
             for offset, dst, abbr in infos]
    footer = data[end:].decode("ascii")
    assert footer.startswith("\n") and footer.endswith("\n")
    assert all(left < right for left, right in zip(times, times[1:]))
    return times, indices, infos, footer.strip("\n")


def names(path):
    zones = set()
    links = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        fields = line.split("#", 1)[0].split()
        if fields and fields[0] in ("Z", "Zone"):
            zones.add(fields[1])
        if fields and fields[0] in ("L", "Link"):
            links[fields[2]] = fields[1]
    for alias, target in links.items():
        visited = {alias}
        while target in links:
            assert target not in visited
            visited.add(target)
            target = links[target]
        assert target in zones
        links[alias] = target
    return zones, links


def offset_table(path):
    times, indices, infos, _ = read_tzif(path)
    initial = previous = infos[0][0]
    changes = []
    for at, index in zip(times, indices):
        after = infos[index][0]
        if after != previous:
            changes.append((at, previous, after))
        previous = after
    return {"initial": initial, "changes": changes}


digits = "0123456789abcdefghijklmnopqrstuvwxyz"


def base36(number):
    sign = "-" if number < 0 else ""
    number = abs(number)
    result = ""
    while number:
        number, digit = divmod(number, 36)
        result = digits[digit] + result
    return sign + (result or "0")


def compact_tzif(path):
    times, indices, infos, footer = read_tzif(path)
    deltas = [at - before for before, at in zip((0, *times), times)]
    return {
        "t": ",".join(map(base36, deltas)),
        "i": "".join(digits[index] for index in indices),
        "y": infos,
        "f": footer,
    }


def seams(edition, name):
    result = set()
    for form in ("stock", "rearguard"):
        times, _, _, footer = read_tzif(edition / form / name)
        if times and footer:
            result.add(times[-1])
    return sorted(result)


def write_json(path, value):
    path.write_text(json.dumps(value, separators=(",", ":"), sort_keys=True), encoding="utf-8")


work, output = map(Path, sys.argv[1:])
edition = work / "2026f"
zones, links = names(edition / "main.zi")
assert len(zones) == 345 and len(links) == 253 and "Factory" in zones
zones.remove("Factory")
reference = {}
for name in sorted(zones):
    table = offset_table(edition / "expanded" / name)
    stock = offset_table(edition / "stock" / name)
    assert table["initial"] == stock["initial"]
    assert table["changes"][:len(stock["changes"])] == stock["changes"]
    table_seams = seams(edition, name)
    assert all(at < 4102444800 for at in table_seams)
    reference[name] = {**table, "seams": table_seams}

old = work / "2026a"
old_zones, old_links = names(old / "rearguard.zi")
old_listed = {
    fields[2] for line in (old / "zone1970.tab").read_text(encoding="utf-8").splitlines()
    if line and not line.startswith("#") and (fields := line.split("\t"))
}
write_json(output / "tzdb-2026a.json", {
    "version": "2026a",
    "zones": {name: compact_tzif(old / "rearguard" / name) for name in old_zones},
    "links": old_links,
    "listed": sorted((old_listed | {"UTC"}) & (old_zones | old_links.keys())),
})
write_json(output / "reference.json", {
    "zones": reference,
    "links": links,
    "old": {name: offset_table(old / "expanded" / name) for name in ("America/Vancouver", "America/Havana")},
})
print(f"Reference 2026f includes {len(zones)} zones and {len(links)} links, excluding Factory by policy")
print(f"Fixture 2026a contains {len(old_zones)} zones and {len(old_links)} links")
