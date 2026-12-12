import sys
path = "packages/browser/test/installed.ts"
old = "            const callMs = performance.now() - began;\n"
new = old + "            console.log(`callMs ${callMs.toFixed(2)}`);\n"
text = open(path).read()
if text.count(old) != 1:
    sys.exit("log point matches %d times" % text.count(old))
open(path, "w").write(text.replace(old, new))
