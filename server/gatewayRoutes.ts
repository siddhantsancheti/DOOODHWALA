import { Router } from "express";
import { db } from "./db";
import { sql } from "drizzle-orm";

const router = Router();

// The Android SMS gateway: a phone on a desk, running the DooodhwalaGateway
// app, polling this queue and sending each message with its own SIM. It
// replaces Firebase Phone Auth's SMS, which was billed per message.
//
// Every row in this queue is an OTP (OTPService is the only producer), so the
// timings below are tuned to an OTP's 10-minute life. If anything else ever
// queues SMS here, revisit FRESH_MINUTES — a bill reminder is still worth
// sending an hour late, a login code is not.
const GATEWAY_SECRET = process.env.GATEWAY_SECRET;

if (!GATEWAY_SECRET) {
    console.error("[Gateway] GATEWAY_SECRET is not set — the SMS gateway cannot authenticate, so no OTP will be delivered.");
}

const MAX_ATTEMPTS = 3;
const BATCH_SIZE = 10;

// A code that arrives after the OTP has expired is worse than none: the user
// types it, it fails, and they trust the app less. Stop trying at 15 minutes.
const FRESH_MINUTES = 15;

// The gateway claims a row, sends, and reports back within seconds. Still
// 'processing' after this long means the phone died, lost the network, or was
// killed mid-send.
const STUCK_MINUTES = 2;

const requireGatewayAuth = (req: any, res: any, next: any) => {
    // No secret configured means no caller can be trusted, so refuse rather
    // than compare against undefined and let `undefined === undefined` through.
    if (!GATEWAY_SECRET) {
        return res.status(503).json({ message: "Gateway not configured" });
    }
    if (req.headers['x-gateway-secret'] !== GATEWAY_SECRET) {
        return res.status(401).json({ message: "Unauthorized Gateway" });
    }
    next();
};

// GET /api/gateway/pending — hand the phone its next batch.
//
// Claiming and selecting are ONE statement on purpose. Reading the pending
// rows and marking them afterwards leaves a window in which the same OTP goes
// out twice: the phone sends the SMS, the status report is lost to a network
// blip, the row is still 'pending', and the next poll 30 seconds later sends
// it again. Each duplicate is a real SMS off a real SIM with a daily cap.
//
// FOR UPDATE SKIP LOCKED is what makes it safe to point more than one phone at
// this queue — a second gateway steps over the rows the first has taken rather
// than blocking on them or grabbing the same batch.
router.get("/pending", requireGatewayAuth, async (_req, res) => {
    try {
        const claimed = await db.execute(sql`
            UPDATE sms_queue
               SET status = 'processing',
                   attempts = COALESCE(attempts, 0) + 1,
                   last_attempt_at = now(),
                   updated_at = now()
             WHERE id IN (
                   SELECT id
                     FROM sms_queue
                    WHERE status = 'pending'
                      AND COALESCE(attempts, 0) < ${MAX_ATTEMPTS}
                      AND created_at > now() - ${`${FRESH_MINUTES} minutes`}::interval
                    ORDER BY created_at
                    LIMIT ${BATCH_SIZE}
                    FOR UPDATE SKIP LOCKED
             )
            RETURNING id, phone, message
        `);

        res.json({ success: true, messages: claimed.rows ?? [] });
    } catch (error) {
        console.error("[Gateway] Error claiming pending messages:", error);
        res.status(500).json({ message: "Server error" });
    }
});

// POST /api/gateway/status — the phone reports what happened.
//
// A failure goes back to 'pending' for another phone or another try, until
// attempts runs out and it becomes terminally 'failed'. The attempt was
// already counted when the row was claimed, so a message that always fails
// stops on its own — the old code reset failed rows to pending without ever
// counting an attempt, which retried a bad number forever.
router.post("/status", requireGatewayAuth, async (req, res) => {
    try {
        const { status, error } = req.body;

        // The gateway sends the id as a JSON string; the column is an integer.
        const id = Number(req.body?.id);
        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({ message: "Missing or invalid id" });
        }
        if (status !== "sent" && status !== "failed") {
            return res.status(400).json({ message: "status must be 'sent' or 'failed'" });
        }

        if (error) {
            console.error(`[Gateway] SMS id=${id} failed on the device: ${String(error).slice(0, 200)}`);
        }

        // 'sent' is final. 'failed' returns to the queue only while attempts
        // remain. Deciding it here, from the attempts already recorded, keeps
        // the whole retry rule in one place.
        const updated = await db.execute(sql`
            UPDATE sms_queue
               SET status = CASE
                     WHEN ${status} = 'sent' THEN 'sent'
                     WHEN COALESCE(attempts, 0) < ${MAX_ATTEMPTS} THEN 'pending'
                     ELSE 'failed'
                   END,
                   last_attempt_at = now(),
                   updated_at = now()
             WHERE id = ${id}
               AND status = 'processing'
            RETURNING id, status
        `);

        // Nothing updated means the row was never claimed, or a stuck-row sweep
        // already took it back. Say so rather than reporting a silent success.
        if ((updated.rows?.length ?? 0) === 0) {
            return res.status(409).json({ success: false, message: "Message is not awaiting a result" });
        }

        res.json({ success: true });
    } catch (error) {
        console.error("[Gateway] Error updating status:", error);
        res.status(500).json({ message: "Server error" });
    }
});

// Housekeeping, run on a cron. Two jobs, both about rows nobody will ever
// report on again.
export async function retryFailedMessages() {
    try {
        // A phone that claimed work and went quiet. Hand the row back so
        // another attempt is possible — it may mean one duplicate SMS if the
        // message actually went out before the phone died, but a login code
        // that never arrives is the worse failure, and attempts still caps it.
        const released = await db.execute(sql`
            UPDATE sms_queue
               SET status = 'pending',
                   updated_at = now()
             WHERE status = 'processing'
               AND updated_at < now() - ${`${STUCK_MINUTES} minutes`}::interval
            RETURNING id
        `);

        // Past the freshness window the code behind this row has expired, so
        // there is nothing left to deliver. Mark it rather than leaving it
        // 'pending' forever, where it is indistinguishable from real work.
        const expired = await db.execute(sql`
            UPDATE sms_queue
               SET status = 'expired',
                   updated_at = now()
             WHERE status IN ('pending', 'processing')
               AND created_at <= now() - ${`${FRESH_MINUTES} minutes`}::interval
            RETURNING id
        `);

        const releasedCount = released.rows?.length ?? 0;
        const expiredCount = expired.rows?.length ?? 0;
        if (releasedCount || expiredCount) {
            console.log(`[Gateway] Sweep: ${releasedCount} stuck released, ${expiredCount} expired.`);
        }
    } catch (error) {
        console.error("[Gateway] Error in queue sweep:", error);
    }
}

export default router;
