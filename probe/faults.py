"""usage: faults.py <checkout> <log directory> [fault...]  runs the baseline, then plants each fault once"""
import os, subprocess, sys
from pathlib import Path
W, S = Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve()
S.mkdir(parents=True, exist_ok=True)
L, V, X, BR = 'apps/engine/src/lease.ts', 'packages/browser/supervisor.ts', 'packages/browser/executor.ts', './apps/engine/test/browsers.ts'
ONE, SIGN, ANON, READ, POPUP, PERSON, DIES, LOST, WRITE = 'shows one window of a', 'a sign-in in the window of a', 'refuses the window of the anonymous', 'a read of a during', 'opens its sign-in as a popup', 'a person who signs in', 'a Chrome that dies', 'a tab of a that is closed between', 'a send_message of a whose tab closes'
launch = '            const chrome = yield* launchedIn(scope, account, "userDesktop", false);\n'
kill = '            yield* Scope.addFinalizer(scope, Effect.sync(() => process.kill(process.platform === "win32" ? chrome.pid : -chrome.pid, "SIGKILL")));\n'
last = 'if (Option.isSome(pages) && pages.value.length === 0) return yield* end("personClosed");'
LASTS, OLD, HELD = 'a sign-in without expiry', 'a second tab that was open', 'a held file among the old tabs'
reads = '            if (!anonymous && tabPlace.place === "ownDesktop") yield* keepSignIn(chrome, account, own, true);\n'
step = 'onNone: () => prepared(account, tabPlace.place)'
unset = [(L, reads, ''), (L, step, 'onNone: () => Effect.void')]
removal = '    if (keepsSignIn) yield* removeSessions(layout);\n'
guard = 'if (windows.has(account) && !live.has(account)) return Effect.fail(new SessionUnavailable({ account }));'
cached = 'if (windows.has(account) && !live.has(account)) { const kept = Deferred.makeUnsafe<Chrome, LeaseFailure>(); chromes.set(account, kept); return Effect.andThen(Deferred.fail(kept, new SessionUnavailable({ account })), Deferred.await(kept)); }'
death = '    yield* Effect.forkScoped(Effect.andThen(chrome.ended, end("chromeEnded")));\n'
only = '          if (event.method !== "Target.targetDestroyed") continue;\n'
handle = 'return { ended: Deferred.await(ended), raise: Effect.flatMap(Deferred.isDone(ended), (done) => (done ? Effect.void : raise)) };'
F = {
    'f-raise-out': ([(L, handle, 'return { ended: Deferred.await(ended), raise: Effect.void };')], 'raise brings the window of a'),
    'f-read-raises': ([(L, handle, 'raises.set(account, raise);\n          ' + handle), (L, '      const windows = new Map<string, Generation | undefined>();\n', '      const windows = new Map<string, Generation | undefined>();\n      const raises = new Map<string, Effect.Effect<void>>();\n'), (L, 'acquire: (origin) => Effect.flatMap(openChromeOf(account),', 'acquire: (origin) => Effect.flatMap(Effect.andThen(raises.get(account) ?? Effect.void, openChromeOf(account)),')], 'leave the window of b in front'),
    'f-signin-invisible': ([(L, launch, launch.replace('userDesktop', 'ownDesktop'))], ONE),
    'f-second-window': ([(L, '          if (windows.has(account)) return yield* new WindowOpen({ account });\n          const read', '          const read'), (L, '            if (windows.has(account)) return yield* new WindowOpen({ account });\n', '')], ONE),
    'f-window-left': ([(L, 'Effect.acquireRelease(claimed, (held) => held.close("scopeClosed"))', 'Effect.acquireRelease(claimed, () => Effect.void)')], ONE),
    'f-swap-kill': ([(L, launch, launch + kill)], SIGN),
    'f-other-profile': ([(L, '          const layout = accountLayout(data, account);\n          const { executable }', '          const layout = accountLayout(data, windows.has(account) ? `${account}-window` : account);\n          const { executable }')], SIGN),
    'f-anon-window': ([(L, '          if (anonymous) return yield* new NoSignIn({ account });\n', '')], ANON),
    'f-read-visible': ([(L, 'if (windows.has(account) && !live.has(account)) return', 'if (windows.has(`${account}-none`)) return')], READ),
    'f-popup-ends-window': ([(L, death, '    const shown = new Set<string>();\n' + death), (L, only, '          if (event.method === "Target.targetCreated" && isPageCreated(event.params)) shown.add(event.params.targetInfo.targetId);\n' + only), (L, last, 'if (Option.isSome(pages) && isDestroyed(event.params) && shown.has(event.params.targetId)) return yield* end("personClosed");')], POPUP),
    'f-person-unseen': ([(L, last, 'if (Option.isNone(pages)) return yield* end("personClosed");')], PERSON),
    'f-person-waits': ([(L, 'const end = (why: WindowEnd) => Effect.asVoid(Effect.forkIn(close(why), lifetime));', 'const end = (why: WindowEnd) => Effect.asVoid(Deferred.succeed(ended, why));')], PERSON),
    'f-death-as-person': ([(L, 'Effect.andThen(chrome.ended, end("chromeEnded"))', 'Effect.andThen(chrome.ended, end("personClosed"))')], DIES),
    'f-lost-tab-kept': ([(L, 'isDestroyed(event.params) && tabs.has(event.params.targetId)', 'isDestroyed(event.params) && tabs.has(`${event.params.targetId}-none`)')], LOST),
    'f-unavailable-cached': ([(L, guard, cached)], 'a tab of a that is closed while' if sys.platform == 'darwin' else READ),
    'f-session-lost': (unset + [(V, '  ...(keepsSignIn ? ["--restore-last-session"] : []),\n', '')], LASTS),
    'f-setting-out': (unset, LASTS),
    'f-setting-visible': ([(L, step, 'onNone: () => Effect.void'), (L, launch, launch + '            yield* keepSignIn(chrome, account, yield* ownPages, false);\n')], LASTS),
    'f-last-profile': ([(V, '  "--profile-directory=Default",\n', '')], 'a second Chrome profile that the person'),
    'f-old-tab': ([(V, removal, '')], OLD),
    'f-removal-ignored': ([(V, removal, '    if (keepsSignIn) yield* Effect.ignore(removeSessions(layout));\n')], HELD),
    'f-removal-cached': ([(L, 'if (Exit.isFailure(exit) && chromes.get(account) === made) chromes.delete(account);', '')], HELD),
    'f-no-retry': ([(V, 'const sessionsRemovedWithin = Duration.seconds(1);', 'const sessionsRemovedWithin = Duration.zero;')], HELD),
    'f-write-unsent': ([(X, '(carriesWrite ? unanswered(operation) : lost(account)(failure))', '(carriesWrite ? unavailable : lost(account)(failure))')], WRITE),
}

if sys.platform == 'darwin':
    F['f-read-ends-window'] = ([(L, 'Effect.suspend(() => (windows.get(account) === chrome ? Effect.void : retired))', 'retired')], 'a tab of a that is reloaded while|a person who signs in as b')
    F['f-window-unclosed'] = ([(L, '(!closed || live.get(account) !== read.generation)', '(live.get(account) !== read.generation)')], 'whose pages Chrome keeps open')

def run(name, test):
    r = subprocess.run(['bun', 'test', '--timeout', '120000', BR, '-t', test], cwd=W, capture_output=True, text=True, encoding='utf-8', errors='replace')
    out = r.stdout + r.stderr
    (S / f'{name}.log').write_text(out, encoding='utf-8')
    print('==', name, 'exit', r.returncode, flush=True)
    for line in out.splitlines():
        if line.startswith(('+ ', '- ', '(fail)', '(pass)')) or 'timed out' in line or line.startswith('error:'): print('  ', line[:240].encode('ascii', 'replace').decode(), flush=True)
    return r.returncode

base = run('base', 'the sign-in window of an account|a signed-in account whose tab goes away')
green = []
for name in sys.argv[3:] or list(F):
    edits, test = F[name]
    saved = {f: (W / f).read_bytes() for f, _, _ in edits}
    try:
        for f, a, b in edits:
            text = (W / f).read_bytes().decode().replace('\r\n', '\n')
            assert text.count(a) == 1, (name, text.count(a), a)
            (W / f).write_bytes(text.replace(a, b).encode())
        if run(name, test) == 0: green.append(name)
    finally:
        for f, raw in saved.items(): (W / f).write_bytes(raw)
print('baseline exit:', base, 'faults green:', green or 'none')
sys.exit(bool(base or green))
