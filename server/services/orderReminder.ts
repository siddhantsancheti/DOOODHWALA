import { db } from "../db";
import { customers, milkmen, orders, chatMessages, notifications } from "@shared/schema";
import { and, eq, or, sql, desc, inArray } from "drizzle-orm";
import { notifyUser } from "./notify";
import { householdCustomerIds } from "./households";
import { minutesOfDay } from "./routeNotify";

/**
 * The reminder that arrives BEFORE the milkman does.
 *
 * nudgeCustomerToOrder already nags a customer, but only once the round is
 * under way — the milkman is one stop from the door and the window to actually
 * think about it has gone. This one fires LEAD_HOURS ahead of the slot, while
 * there is still time to decide, and it talks like Duolingo rather than like a
 * system: a streak to protect, escalating cheek when it lapses, and copy that
 * rotates so the same sentence does not arrive every morning.
 *
 * Everything is best effort. A reminder must never break a delivery round.
 */

const LEAD_HOURS = Number(process.env.ORDER_REMINDER_LEAD_HOURS || 3);

// Nobody wants a cow emoji at 3 AM. A 06:00 round minus three hours lands in
// the middle of the night, so a reminder that falls inside the quiet window is
// moved BACK to the evening before — the last moment the customer is awake and
// can still act — rather than forward to a time the milkman has already left.
const QUIET_FROM = Number(process.env.ORDER_REMINDER_QUIET_FROM || 21); // 21:00
const QUIET_UNTIL = Number(process.env.ORDER_REMINDER_QUIET_UNTIL || 7); // 07:00

// How often the cron ticks. A reminder fires when its due minute falls inside
// the tick that just started, so this must match the schedule in index.ts.
export const TICK_MINUTES = 15;

// Two reminders a day is right for a milkman running morning AND evening
// slots; two within six hours is the same slot being nudged twice.
const DEDUP_HOURS = 6;

type Slot = { name: string; start: number; end: number };

/** Every active delivery slot for a milkman, as minutes-of-day, in order. */
function slotsOf(milkman: any): Slot[] {
    const out: Slot[] = [];
    const raw = Array.isArray(milkman?.deliverySlots) ? milkman.deliverySlots : [];
    for (const s of raw) {
        if (s?.isActive === false) continue;
        const start = minutesOfDay(s?.startTime);
        if (start == null) continue;
        out.push({ name: s?.name || "Delivery", start, end: minutesOfDay(s?.endTime) ?? start + 180 });
    }
    if (out.length === 0) {
        const start = minutesOfDay(milkman?.deliveryTimeStart);
        if (start != null) {
            out.push({
                name: "Delivery",
                start,
                end: minutesOfDay(milkman?.deliveryTimeEnd) ?? start + 180,
            });
        }
    }
    return out.sort((a, b) => a.start - b.start);
}

/**
 * The next slot that has not started yet, and the moment its order window
 * opened (the end of the slot before it — so an order placed for this morning
 * does not count as an order for tonight).
 */
export function upcomingSlot(
    milkman: any,
    now: Date,
): { name: string; startsAt: Date; windowOpensAt: Date } | null {
    const slots = slotsOf(milkman);
    if (slots.length === 0) return null;

    const nowMins = now.getHours() * 60 + now.getMinutes();
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);

    const idx = slots.findIndex((s) => s.start > nowMins);
    const at = (dayOffset: number, mins: number) => {
        const d = new Date(midnight);
        d.setDate(d.getDate() + dayOffset);
        d.setMinutes(mins);
        return d;
    };

    // Past the last slot of the day: the next one is tomorrow's first, and its
    // window opened when today's last slot finished.
    if (idx === -1) {
        const first = slots[0];
        const last = slots[slots.length - 1];
        return { name: first.name, startsAt: at(1, first.start), windowOpensAt: at(0, last.end) };
    }

    const slot = slots[idx];
    const prev = idx > 0 ? slots[idx - 1] : null;
    return {
        name: slot.name,
        startsAt: at(0, slot.start),
        // First slot of the day: the window opened when yesterday's last slot
        // ended, which for a single-slot milkman is yesterday's round.
        windowOpensAt: prev ? at(0, prev.end) : at(-1, slots[slots.length - 1].end),
    };
}

/** When to remind for a slot starting at `startsAt`, shifted out of the night. */
export function remindAtFor(startsAt: Date): Date {
    const due = new Date(startsAt.getTime() - LEAD_HOURS * 3600_000);
    const h = due.getHours();
    const inQuiet = QUIET_FROM > QUIET_UNTIL ? h >= QUIET_FROM || h < QUIET_UNTIL : h >= QUIET_FROM && h < QUIET_UNTIL;
    if (!inQuiet) return due;

    // Back to the start of the quiet window, on whichever day that was. A due
    // time of 03:00 belongs to the previous evening's 21:00; a due time of
    // 22:00 belongs to the same evening's 21:00.
    const shifted = new Date(due);
    shifted.setHours(QUIET_FROM, 0, 0, 0);
    if (h < QUIET_UNTIL) shifted.setDate(shifted.getDate() - 1);
    return shifted;
}

/**
 * A calendar day as a single number, counted in the server's own timezone.
 * Date.UTC on the local Y/M/D keeps the arithmetic off the DST and offset
 * questions that getTime()/86400000 would quietly get wrong.
 */
function dayNumber(d: Date | string | null): number {
    const t = d instanceof Date ? d : new Date(d ?? 0);
    return Math.floor(Date.UTC(t.getFullYear(), t.getMonth(), t.getDate()) / 86_400_000);
}

/**
 * Consecutive days, ending today or yesterday, on which this customer ordered.
 * Yesterday still counts: the streak is what today's order would protect, and
 * a reminder sent before today's order must know it is still alive.
 *
 * The day bucketing is done here rather than with ::date in SQL. Grouping on a
 * cast in the select list emits an unaliased expression and leans on drizzle's
 * positional row mapping; reading the timestamps out and counting them in JS is
 * both shorter and impossible to get subtly wrong.
 *
 * ponytail: created_at is written UTC by the database and IST by Node, so an
 * order placed between midnight and 05:30 IST buckets to the previous day. Milk
 * is not ordered at 3 AM, and a streak is a motivational number, not a billed
 * one. The real fix is the connection timezone, not date maths here.
 */
export async function orderStreak(customerId: number): Promise<{ streak: number; daysSinceLast: number | null }> {
    const rows = await db
        .select({ at: orders.createdAt })
        .from(orders)
        .where(and(eq(orders.customerId, customerId), sql`${orders.createdAt} > now() - interval '70 days'`))
        .orderBy(desc(orders.createdAt));

    return streakFromDays(rows.map((r) => dayNumber(r.at)), dayNumber(new Date()));
}

/**
 * The counting itself, split out so it can be tested without a database. An
 * off-by-one here shows up as "🔥 1 day" to someone on their fortieth morning,
 * which is worse than sending nothing.
 */
export function streakFromDays(
    orderDays: number[],
    today: number,
): { streak: number; daysSinceLast: number | null } {
    if (orderDays.length === 0) return { streak: 0, daysSinceLast: null };

    // Distinct days, newest first. Several orders on one day are one day.
    const days = [...new Set(orderDays)].sort((a, b) => b - a);

    const daysSinceLast = today - days[0];
    // Broken already: ordered neither today nor yesterday.
    if (daysSinceLast > 1) return { streak: 0, daysSinceLast };

    let streak = 1;
    for (let i = 1; i < days.length; i++) {
        if (days[i - 1] - days[i] !== 1) break;
        streak++;
    }
    return { streak, daysSinceLast };
}

/**
 * "45 min", "3h", "9h" — always a duration, never a phrase.
 *
 * It used to return "tomorrow morning" for a long gap, which produced
 * "tomorrow morning left to place your order" the moment it landed in a
 * sentence that wanted a duration. Which day's round it is belongs in its own
 * word (below), not smuggled into this one.
 */
function leftPhrase(minutes: number): string {
    if (minutes <= 0) return "right now";
    if (minutes < 60) return `${minutes} min`;
    return `${Math.round(minutes / 60)}h`;
}

/**
 * Duolingo's actual trick is not the owl, it is that the message knows where
 * you are: a streak to lose reads differently from a month of silence. Four
 * tiers, each with variants picked by the day so the same line does not land
 * two mornings running.
 */
export function reminderCopy(opts: {
    streak: number;
    daysSinceLast: number | null;
    minutesLeft: number;
    slotName?: string;
    dayIndex: number;
    /** False when the quiet-hours shift pushed this to the evening before. */
    sameDay?: boolean;
}): { title: string; body: string } {
    const { streak, daysSinceLast, minutesLeft, dayIndex } = opts;
    const left = leftPhrase(minutesLeft);
    const slot = opts.slotName && opts.slotName.toLowerCase() !== "delivery" ? `${opts.slotName.toLowerCase()} ` : "";
    // A reminder sent at 9 PM is about tomorrow's round, and calling it
    // "today's order" is the kind of small wrongness that makes an app feel
    // automated.
    const day = opts.sameDay === false ? "tomorrow's" : "today's";

    const pick = <T,>(variants: T[]): T => variants[dayIndex % variants.length];

    // A streak worth protecting. The strongest hook there is — lead with it.
    if (streak >= 3) {
        return pick([
            {
                title: `🔥 ${streak} days — don't stop now`,
                body: `Your streak ends unless ${day} ${slot}order is in. ${left} left.`,
            },
            {
                title: `🔥 ${streak}-day streak`,
                body: `${left} left to keep it alive. Place ${day} ${slot}order.`,
            },
            {
                title: `🥛 ${streak} days of milk`,
                body: `That streak took work. ${left} left to make it ${streak + 1}.`,
            },
        ]);
    }

    // Never ordered. Not a lapse — an invitation.
    if (daysSinceLast === null) {
        return pick([
            { title: "🥛 Your first order is waiting", body: `The round starts in ${left}. Pick your milk and we'll bring it.` },
            { title: "🐄 Ready when you are", body: `${left} until the round. Your first order takes about ten seconds.` },
        ]);
    }

    // Ordered today or yesterday. Friendly — they have done nothing wrong.
    if (daysSinceLast <= 1) {
        return pick([
            { title: "🥛 Milk o'clock", body: `${left} left to place ${day} ${slot}order.` },
            { title: "🐄 Same as yesterday?", body: `${left} until the round starts. Tap to repeat your usual.` },
            { title: "🥛 Order window closing", body: `${left} left for ${day} milk.` },
        ]);
    }

    // A few days quiet. This is where Duolingo starts getting personal.
    if (daysSinceLast <= 6) {
        return pick([
            { title: "🐄 Everything alright?", body: `No order for ${daysSinceLast} days. Your dairyman is starting to wonder. ${left} left.` },
            { title: "🥛 We kept some aside", body: `${daysSinceLast} days without an order. ${left} to change that.` },
            { title: "🐄 Your usual, then?", body: `It has been ${daysSinceLast} days. The round leaves in ${left}.` },
        ]);
    }

    // Long gone. The famous passive-aggressive one.
    return pick([
        {
            title: "🐄 These reminders aren't working, are they?",
            body: `${daysSinceLast} days. We'll send one more anyway — ${left} until the round.`,
        },
        {
            title: "🥛 Still here. Still got milk.",
            body: `${daysSinceLast} days since your last order. The door's open, ${left} left.`,
        },
    ]);
}

/**
 * One cron tick. Finds every milkman whose reminder time falls inside this
 * tick and nudges each of their customers who has not ordered for the slot.
 *
 * @returns how many reminders went out — the cron logs it, tests assert on it.
 */
export async function sendOrderReminders(now = new Date()): Promise<number> {
    let sent = 0;
    try {
        const active = await db.select().from(milkmen).where(eq(milkmen.isAvailable, true));

        for (const milkman of active) {
            const slot = upcomingSlot(milkman, now);
            if (!slot) continue;

            const due = remindAtFor(slot.startsAt);
            const sinceDue = now.getTime() - due.getTime();
            if (sinceDue < 0 || sinceDue >= TICK_MINUTES * 60_000) continue;

            const mine = await db
                .select()
                .from(customers)
                .where(eq(customers.assignedMilkmanId, milkman.id));

            for (const customer of mine) {
                try {
                    if (!customer.userId) continue;

                    // An auto-send preset places the order without them. Nagging
                    // someone about a decision they already automated is noise.
                    const preset = customer.presetOrder as any;
                    if (preset?.autoSend === true) continue;

                    // Already ordered for this slot?
                    //
                    // Compared with a relative interval rather than an absolute
                    // timestamp on purpose: created_at is written UTC by the DB
                    // on some paths and IST by Node on others, and a relative
                    // comparison errs toward "yes, they ordered" — which costs a
                    // skipped reminder, never a nag to someone who did order.
                    const windowHours = Math.max(
                        1,
                        Math.ceil((now.getTime() - slot.windowOpensAt.getTime()) / 3600_000),
                    );
                    // Anyone in the household counts: one household orders once,
                    // so the spouse of someone who already ordered hears nothing.
                    const { customerIds, groupId } = await householdCustomerIds({
                        id: customer.id,
                        userId: customer.userId,
                    });
                    const placedBy = groupId
                        ? or(inArray(chatMessages.customerId, customerIds), eq(chatMessages.familyChatId, groupId))
                        : eq(chatMessages.customerId, customer.id);

                    const [ordered] = await db
                        .select({ id: chatMessages.id })
                        .from(chatMessages)
                        .where(
                            and(
                                placedBy,
                                eq(chatMessages.messageType, "order"),
                                eq(chatMessages.senderType, "customer"),
                                sql`${chatMessages.createdAt} > now() - make_interval(hours => ${windowHours}::int)`,
                            ),
                        )
                        .limit(1);
                    if (ordered) continue;

                    // Already reminded for this slot?
                    const [recent] = await db
                        .select({ id: notifications.id })
                        .from(notifications)
                        .where(
                            and(
                                eq(notifications.userId, customer.userId),
                                eq(notifications.type, "order_reminder"),
                                sql`${notifications.createdAt} > now() - make_interval(hours => ${DEDUP_HOURS}::int)`,
                            ),
                        )
                        .limit(1);
                    if (recent) continue;

                    const { streak, daysSinceLast } = await orderStreak(customer.id);
                    const { title, body } = reminderCopy({
                        streak,
                        daysSinceLast,
                        minutesLeft: Math.round((slot.startsAt.getTime() - now.getTime()) / 60_000),
                        slotName: slot.name,
                        sameDay: slot.startsAt.toDateString() === now.toDateString(),
                        dayIndex: Math.floor(now.getTime() / 86_400_000),
                    });

                    await notifyUser(customer.userId, title, body, {
                        type: "order_reminder",
                        relatedId: milkman.id,
                        data: { streak: String(streak), slot: slot.name },
                    });
                    sent++;
                } catch (err) {
                    console.error(`[orderReminder] customer ${customer.id} failed:`, err);
                }
            }
        }
    } catch (err) {
        console.error("[orderReminder] tick failed:", err);
    }
    return sent;
}
