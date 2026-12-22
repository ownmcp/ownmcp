import json, sys
rows = [json.loads(line.split("P8-LEASE ", 1)[1]) for line in open(sys.argv[1]) if "P8-LEASE " in line]
pairs = [rows[i : i + 2] for i in range(0, len(rows), 2)]
for first, second in pairs:
    assert (first["round"], second["round"]) == (1, 2) and first["probe"] == second["probe"]
    clean = first.get("stopped", {}).get("step") == 1
    read = [row.get("answer") == {"id": "a"} for row in (first, second)]
    sized = [len(row.get("tabs", [])) == 2 and all(min(tab[3:7]) > 0 for tab in row["tabs"]) for row in (first, second)]
    page = [len(row.get("tabs", [])) == 2 and all(tab[1] == "visible" and tab[2] and tab[7] for tab in row["tabs"]) for row in (first, second)]
    print("P8-GATE", first["probe"], "firstStop", first.get("stopped", {}).get("step"), "read", read, "sized", sized, "page", page, "windows", [first.get("windows"), second.get("windows")], "newPid", first.get("pid") != second.get("pid"), "restart", ("holds" if read[1] and sized[1] and page[1] else "fails") if clean else "unmeasured")
