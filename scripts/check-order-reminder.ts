// When the order reminder fires, and what it says when it does.
//
// Two things here are easy to get wrong and impossible to notice in staging.
//
// The first is the clock. A 06:00 round minus three hours is 03:00, and a
// notification at 3 AM is how an app gets uninstalled. The quiet-hours shift
// has to move that reminder BACK to the evening before, never forward to a
// time the milkman has already left.
//
// The second is the tick. The cron runs every 15 minutes and each reminder
// fires in exactly one tick. Off-by-one there means either a silent day or the
// same customer nudged four times an hour.
//
// Run: npx tsx scripts/check-order-reminder.ts
import assert from "node:assert/strict";

// db.ts throws at import time without this, and the import is hoisted above any
// plain assignment — hence the dynamic import below. Nothing here runs a query;
// a pg Pool does not dial until someone asks it for a connection.
process.env.DATABASE_URL ||= "postgres://unused/check";
const { upcomingSlot, remindAtFor, reminderCopy, streakFromDays, TICK_MINUTES } = await import(
    "../server/services/orderReminder"
);

const at = (day: number, h: number, m = 0) => new Date(2026, 11, day, h, m, 0, 0);
const hhmm = (d: Date) => `${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

// ── A single morning round, the common case ──────────────────────────────
const morning = { deliveryTimeStart: "06:00", deliveryTimeEnd: "09:00", deliverySlots: [] };

{
    const slot = upcomingSlot(morning, at(22, 4))!;
    assert.equal(hhmm(slot.startsAt), "22 06:00", "at 04:00 the next slot is today's 06:00");
}
{
    // After the round has finished, the next one is tomorrow's.
    const slot = upcomingSlot(morning, at(22, 11))!;
    assert.equal(hhmm(slot.startsAt), "23 06:00", "after the round, next slot is tomorrow");
    assert.equal(hhmm(slot.windowOpensAt), "22 09:00", "tomorrow's window opened when today's round ended");
}
{
    // The whole point: 06:00 - 3h = 03:00, which must NOT be when it fires.
    const due = remindAtFor(at(23, 6));
    assert.equal(hhmm(due), "22 21:00", "a 3 AM reminder is moved back to the evening before");
}

// ── An evening round, where the literal rule is already fine ──────────────
{
    const due = remindAtFor(at(22, 17));
    assert.equal(hhmm(due), "22 14:00", "a 17:00 slot reminds at 14:00, unshifted");
}
{
    // A due time after dark but before midnight shifts to 21:00 that SAME
    // night, not the night before: a 01:00 slot reminds at 21:00 the evening
    // it is still the 22nd, nine hours before the milk.
    assert.equal(hhmm(remindAtFor(at(23, 1))), "22 21:00", "a 22:00 due time belongs to its own evening");
    assert.equal(hhmm(remindAtFor(at(23, 2))), "22 21:00", "a 23:00 due time belongs to its own evening");
    // 20:30 is before quiet hours start, so it is left exactly where it is.
    assert.equal(hhmm(remindAtFor(at(22, 23, 30))), "22 20:30", "a due time before 21:00 is not shifted");
}

// ── Two slots a day get two separate reminders ────────────────────────────
const twoSlots = {
    deliveryTimeStart: "06:00",
    deliveryTimeEnd: "09:00",
    deliverySlots: [
        { name: "Morning", startTime: "06:00", endTime: "09:00", isActive: true },
        { name: "Evening", startTime: "17:00", endTime: "19:00", isActive: true },
    ],
};
{
    const am = upcomingSlot(twoSlots, at(22, 4))!;
    assert.equal(am.name, "Morning");
    const pm = upcomingSlot(twoSlots, at(22, 10))!;
    assert.equal(pm.name, "Evening", "once morning has gone, evening is next");
    assert.equal(hhmm(pm.windowOpensAt), "22 09:00", "evening orders count from the end of the morning round");
    assert.equal(hhmm(remindAtFor(pm.startsAt)), "22 14:00");
    // The two reminders are far enough apart that the 6-hour dedup keeps both.
    const gapHours = (remindAtFor(pm.startsAt).getTime() - remindAtFor(am.startsAt).getTime()) / 3600_000;
    assert.ok(gapHours >= 6, `morning and evening reminders are ${gapHours}h apart, dedup needs >= 6`);
}
{
    const inactive = { ...twoSlots, deliverySlots: [...twoSlots.deliverySlots, { name: "Night", startTime: "22:00", isActive: false }] };
    assert.equal(upcomingSlot(inactive, at(22, 20))!.name, "Morning", "an inactive slot is not a slot");
}

// ── A milkman with no usable times is skipped, not crashed on ─────────────
assert.equal(upcomingSlot({ deliverySlots: [] }, at(22, 6)), null);
assert.equal(upcomingSlot({ deliveryTimeStart: "whenever" }, at(22, 6)), null);

// ── Every reminder lands in exactly one tick ──────────────────────────────
// Walk a full day of ticks past a 17:00 slot and count the firings.
{
    let fires = 0;
    for (let m = 0; m < 24 * 60; m += TICK_MINUTES) {
        const now = at(22, 0, m);
        const slot = upcomingSlot(twoSlots, now);
        if (!slot) continue;
        const since = now.getTime() - remindAtFor(slot.startsAt).getTime();
        if (since >= 0 && since < TICK_MINUTES * 60_000) fires++;
    }
    assert.equal(fires, 2, `a two-slot day should fire twice, fired ${fires}`);
}
{
    // A slot start that is not on a tick boundary must still fire once.
    const odd = { deliveryTimeStart: "17:07", deliveryTimeEnd: "19:00", deliverySlots: [] };
    let fires = 0;
    for (let m = 0; m < 24 * 60; m += TICK_MINUTES) {
        const now = at(22, 0, m);
        const slot = upcomingSlot(odd, now);
        if (!slot) continue;
        const since = now.getTime() - remindAtFor(slot.startsAt).getTime();
        if (since >= 0 && since < TICK_MINUTES * 60_000) fires++;
    }
    assert.equal(fires, 1, `a 17:07 slot should fire once a day, fired ${fires}`);
}

// ── Counting the streak ───────────────────────────────────────────────────
const T = 20_000; // an arbitrary "today"
{
    assert.deepEqual(streakFromDays([], T), { streak: 0, daysSinceLast: null }, "never ordered");
    assert.deepEqual(streakFromDays([T], T), { streak: 1, daysSinceLast: 0 }, "ordered today");

    // Yesterday still counts: the reminder goes out BEFORE today's order, so a
    // streak the customer is about to extend must still read as alive.
    assert.deepEqual(streakFromDays([T - 1], T), { streak: 1, daysSinceLast: 1 }, "ordered yesterday");
    assert.equal(streakFromDays([T - 1, T - 2, T - 3], T).streak, 3, "three days up to yesterday");
    assert.equal(streakFromDays([T, T - 1, T - 2, T - 3], T).streak, 4, "four days including today");

    // Two days quiet is a broken streak, not a two-day one.
    assert.deepEqual(streakFromDays([T - 2, T - 3, T - 4], T), { streak: 0, daysSinceLast: 2 }, "gap breaks it");
    assert.deepEqual(streakFromDays([T - 30], T), { streak: 0, daysSinceLast: 30 }, "long gone");

    // A hole in the middle stops the count there.
    assert.equal(streakFromDays([T, T - 1, T - 3, T - 4], T).streak, 2, "the count stops at the hole");

    // Several orders in one day are one day, in any order, deduped.
    assert.equal(streakFromDays([T, T, T - 1, T - 1, T - 2], T).streak, 3, "same-day orders count once");
    assert.equal(streakFromDays([T - 2, T, T - 1], T).streak, 3, "unsorted input still counts");
}

// ── The copy says the right thing to the right person ────────────────────
const copy = (o: Partial<Parameters<typeof reminderCopy>[0]>) =>
    reminderCopy({ streak: 0, daysSinceLast: null, minutesLeft: 180, dayIndex: 0, ...o });

{
    const c = copy({ streak: 12, daysSinceLast: 0 });
    assert.ok(/12/.test(c.title + c.body), "a streak worth protecting is named");
}
{
    const c = copy({ daysSinceLast: null });
    assert.ok(!/streak|0 days/i.test(c.title + c.body), "someone who never ordered has no streak to lose");
}
{
    const c = copy({ streak: 0, daysSinceLast: 4 });
    assert.ok(/4 days/.test(c.body), "a few days quiet is said out loud");
}
{
    const c = copy({ streak: 0, daysSinceLast: 30 });
    assert.ok(/30/.test(c.body), "a long lapse is said out loud");
}
{
    // Rotation: the same tier must not produce the same line every day.
    const lines = new Set([0, 1, 2].map((dayIndex) => copy({ streak: 5, daysSinceLast: 0, dayIndex }).title));
    assert.ok(lines.size > 1, "copy rotates by day so it does not go stale");
}
{
    // A streak of 2 is not a streak worth shouting about.
    const c = copy({ streak: 2, daysSinceLast: 1 });
    assert.ok(!/2-day|2 days/.test(c.title), "a 2-day streak is not advertised as one");
}

// ── The time phrase matches the gap it describes ──────────────────────────
assert.ok(/3h/.test(copy({ minutesLeft: 180 }).body), "three hours reads as 3h");
assert.ok(/45 min/.test(copy({ minutesLeft: 45 }).body), "under an hour reads in minutes");
assert.ok(/9h/.test(copy({ minutesLeft: 540 }).body), "the evening-before gap still reads as a duration");

// The duration is always duration-shaped. It used to return "tomorrow morning"
// for a long gap, which read as "tomorrow morning left to place your order"
// wherever a sentence wanted a number.
for (const minutesLeft of [30, 180, 540, 780]) {
    for (const args of [{ streak: 9, daysSinceLast: 0 }, { streak: 0, daysSinceLast: 1 }]) {
        const body = copy({ ...args, minutesLeft }).body;
        assert.ok(
            !/(tomorrow|tonight) (morning )?(left|to keep|until)/.test(body),
            `a phrase leaked into a duration slot: ${body}`,
        );
    }
}

// Which day's round it is comes from sameDay, not from the duration.
{
    const tonight = copy({ streak: 9, daysSinceLast: 0, minutesLeft: 540, sameDay: false, dayIndex: 1 });
    assert.ok(/tomorrow's/.test(tonight.body), `an evening reminder is about tomorrow: ${tonight.body}`);
    assert.ok(!/today's/.test(tonight.body), `an evening reminder must not say today: ${tonight.body}`);
    const today = copy({ streak: 9, daysSinceLast: 0, minutesLeft: 180, sameDay: true, dayIndex: 1 });
    assert.ok(/today's/.test(today.body), `a same-day reminder says today: ${today.body}`);
}

for (const minutesLeft of [0, 1, 59, 60, 179, 1200, 1440]) {
    const c = copy({ minutesLeft });
    assert.ok(c.title.length > 0 && c.body.length > 0, `no empty copy at ${minutesLeft} min`);
    assert.ok(!/NaN|undefined|null/.test(c.title + c.body), `clean copy at ${minutesLeft} min`);
}

// A notification tray shows very little. Anything past this is cut mid-word.
for (const args of [
    { streak: 365, daysSinceLast: 0 },
    { streak: 0, daysSinceLast: 999 },
    { streak: 0, daysSinceLast: null },
    { streak: 7, daysSinceLast: 1, slotName: "Evening" },
] as Partial<Parameters<typeof reminderCopy>[0]>[]) {
    for (const dayIndex of [0, 1, 2]) {
        const c = copy({ ...args, dayIndex });
        assert.ok(c.title.length <= 65, `title too long (${c.title.length}): ${c.title}`);
        assert.ok(c.body.length <= 120, `body too long (${c.body.length}): ${c.body}`);
    }
}

console.log("check-order-reminder: OK");
