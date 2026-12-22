#!/bin/bash
# parts: supervisor measure lost tests faults[:name,...] fixture
bad=0; mkdir -p out
py=python3; command -v python3 >/dev/null || py=python
[ "$(uname)" = Linux ] && sudo apt-get install -y --no-install-recommends xdotool >/dev/null
for part in $PARTS; do
  echo "##### $part"
  case $part in
    measure) bash probe/on-user-display.sh bun apps/engine/probe/measure.ts 2>&1 | tee out/measure.log ;;
    rounds) bash probe/on-user-display.sh bun apps/engine/probe/rounds.ts 2>&1 | tee out/rounds.log ;;
    lost) bash probe/on-user-display.sh bun apps/engine/probe/lost.ts 2>&1 | tee out/lost.log ;;
    tests) bash probe/on-user-display.sh bun test --timeout 120000 ./apps/engine/test/browsers.ts -t "the sign-in window of an account|a signed-in account whose tab goes away" > out/tests.log 2>&1 || bad=1; tail -150 out/tests.log ;;
    faults*) names=${part#faults}; names=${names#:}; bash probe/on-user-display.sh $py -I probe/faults.py . out ${names//,/ } || bad=1 ;;
    supervisor) bun test --timeout 120000 ./packages/browser/supervisor.test.ts > out/supervisor.log 2>&1 || bad=1; tail -80 out/supervisor.log ;;
    fixture) bash probe/on-user-display.sh bun run e2e:fixture > out/fixture.log 2>&1 || bad=1; grep -aE '^ *[0-9]+ (pass|skip|fail)$|^\(fail\)|^Ran ' out/fixture.log ;;
  esac
done
exit $bad
