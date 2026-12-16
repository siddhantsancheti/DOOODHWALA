// Polling against the server's own per-IP ceiling.
//   node scripts/check-polling.mjs
//
// Every refetchInterval is a standing request every N seconds for as long as a
// screen is open, and the API limiter counts them all. The chat screen used to
// poll every 4 seconds: 225 requests per 15 minutes from one query, past a
// ceiling of 200 — the screen 429'd itself, and the app looked broken to a user
// who had done nothing but leave a conversation open.
//
// Nothing anywhere connects the two numbers, so this does. It adds up the
// worst case (every poll at its fastest, all at once) and checks it still fits
// inside the ceiling with room for everything else a session does.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';
import assert from 'node:assert/strict';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const WINDOW_MINUTES = 15;   // must match windowMs in server/index.ts
const HEADROOM = 0.75;       // polls may claim this much of the ceiling

// The production ceiling, read from the server rather than copied.
const index = readFileSync(join(root, 'server/index.ts'), 'utf8');
const windowMs = /windowMs:\s*(\d+)\s*\*\s*60\s*\*\s*1000/.exec(index);
assert.ok(windowMs, 'server/index.ts: cannot find the limiter window');
assert.equal(Number(windowMs[1]), WINDOW_MINUTES, 'the limiter window moved — update WINDOW_MINUTES here');
const ceiling = /max:.*?:\s*(\d+),/s.exec(index);
assert.ok(ceiling, 'server/index.ts: cannot find the production request ceiling');
const max = Number(ceiling[1]);

// Every poll in the app, at its fastest. A ternary gets its smaller branch:
// that is the disconnected case, which is when the poll is the only transport.
const walk = (dir) => readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p)
        : /\.tsx?$/.test(name) ? [p] : [];
});

const polls = [];
for (const file of walk(join(root, 'mobile-app/src'))) {
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(/refetchInterval:\s*([^,\n]+)/g)) {
        const numbers = [...m[1].matchAll(/\d+/g)].map((n) => Number(n[0])).filter((n) => n > 0);
        if (!numbers.length) continue;   // false, undefined, or a variable
        polls.push({ file: relative(root, file), ms: Math.min(...numbers) });
    }
}

assert.ok(polls.length, 'found no refetchInterval at all — this check has stopped checking anything');

const perWindow = (ms) => (WINDOW_MINUTES * 60 * 1000) / ms;
let total = 0;
for (const poll of polls) {
    const count = perWindow(poll.ms);
    total += count;
    assert.ok(count <= max,
        `${poll.file}: polling every ${poll.ms}ms is ${Math.round(count)} requests per ${WINDOW_MINUTES} minutes, past the ceiling of ${max} on its own`);
}

assert.ok(total <= max * HEADROOM,
    `polling adds up to ${Math.round(total)} requests per ${WINDOW_MINUTES} minutes against a ceiling of ${max}`
    + ` — that leaves nothing for anything else a session does. Slow a poll, or raise the ceiling in server/index.ts.`);

console.log(`check-polling: ${polls.length} polls, worst case ${Math.round(total)}/${max} requests per ${WINDOW_MINUTES} min — ok`);
