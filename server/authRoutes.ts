import { Router } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { db } from "./db";
import { users, otpCodes, termsAcceptances } from "@shared/schema";
import { eq, and, gt } from "drizzle-orm";
import { currentTermsVersion, isTermsRole } from "./legal";
import jwt from "jsonwebtoken";
import { z } from "zod";

const router = Router();
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) throw new Error("JWT_SECRET is required");

/**
 * How long a session lasts before the user must request another OTP.
 *
 * This is a billing decision as much as a security one. Every expiry costs one
 * SMS: at 30 days, five thousand users generate five thousand verifications a
 * month whether or not anyone did anything, which at Indian SMS rates would
 * cost more than the platform earns at that scale. A year brings the same user
 * base down to a few hundred.
 *
 * A milk-delivery app is not a bank. The token carries no authority beyond the
 * user's own orders and bills, it lives in SecureStore, and a lost phone is
 * handled by deleting the user rather than by waiting a month for a token to
 * lapse. Overridable so it can be shortened without a deploy if that changes.
 */
const SESSION_TTL: jwt.SignOptions["expiresIn"] =
    (process.env.SESSION_TTL as jwt.SignOptions["expiresIn"]) || "365d";

import { OTPService } from "./services/otpService";
import { deleteUserAndData } from "./adminRoutes";
// Importing fcmService initializes the firebase-admin app (side effect) so we
// can verify Firebase ID tokens for phone-auth login below.
import { getApps } from "firebase-admin/app";
import { getAuth, type DecodedIdToken } from "firebase-admin/auth";
import "./services/fcmService";
import { notifyOps } from "./services/ops";

// Shared: find-or-create a user for a verified phone number and return our JWT.
// Used by both the legacy OTP flow and Firebase phone-auth login.
async function issueSessionForPhone(phone: string, res: any) {
    const normalize = (p: string) => (p || "").replace(/\D/g, "").slice(-10);
    const adminPhone = process.env.ADMIN_PHONE || "8087906174";
    const isAdmin = normalize(phone) === normalize(adminPhone) && normalize(phone).length === 10;
    if (isAdmin) console.log(`[Auth] Admin phone matched: ${normalize(phone)}`);

    let [user] = await db.select().from(users).where(eq(users.phone, phone)).limit(1);
    const isNewUser = !user;
    if (!user) {
        const userId = crypto.randomUUID();
        const digits = phone.replace(/\D/g, "").slice(-6);
        const suffix = Math.random().toString(36).slice(2, 6);
        const username = `user_${digits}_${suffix}`;
        // Phone is verified by Firebase/OTP at this point → mark the user verified.
        [user] = await db
            .insert(users)
            .values({ id: userId, phone, username, userType: isAdmin ? "admin" : null, isVerified: true })
            .returning();
    } else if ((isAdmin && user.userType !== "admin") || !user.isVerified) {
        // Promote to admin if needed and/or flip the verified flag now that the
        // phone has been verified via OTP.
        [user] = await db
            .update(users)
            .set({
                userType: isAdmin ? "admin" : user.userType,
                isVerified: true,
                lastActiveAt: new Date(),
            })
            .where(eq(users.id, user.id))
            .returning();
    }

    // Every sign-in, marked as first-time or returning. A brand-new phone that
    // never comes back is the signal worth seeing early.
    notifyOps(isNewUser ? "signup" : "login",
        isNewUser
            ? `First login: ${phone}`
            : `Login: ${phone}${user.userType ? ` (${user.userType})` : " — still no role picked"}`);

    const token = jwt.sign({ id: user.id, phone: user.phone }, JWT_SECRET!, { expiresIn: SESSION_TTL });
    return res.json({ success: true, message: "Login successful", accessToken: token, user });
}

// POST /api/auth/firebase-login
// Exchanges a Firebase phone-auth ID token for our app JWT. Firebase (Google)
// handles SMS delivery + verification; we just trust the verified token here.
router.post("/firebase-login", async (req, res) => {
    try {
        const { idToken } = req.body;
        if (!idToken) return res.status(400).json({ message: "idToken is required" });

        if (getApps().length === 0) {
            console.error("[Auth] Firebase Admin not initialized — check FIREBASE_SERVICE_ACCOUNT on the server.");
            return res.status(500).json({ message: "Server auth not configured (Firebase Admin not initialized)." });
        }

        let decoded: DecodedIdToken;
        try {
            decoded = await getAuth().verifyIdToken(idToken);
        } catch (err: any) {
            console.error("[Auth] Firebase token verify failed:", err?.code, err?.message);
            return res.status(401).json({ message: "Invalid or expired Firebase token" });
        }

        const phone = decoded.phone_number;
        if (!phone) return res.status(400).json({ message: "Token has no phone number" });

        return await issueSessionForPhone(phone, res);
    } catch (error: any) {
        console.error("Firebase login error:", error);
        return res.status(500).json({ message: "Server error during Firebase login" });
    }
});

// Rate limits for requesting an OTP.
//
// These matter more than they used to. Firebase Phone Auth used to send the
// SMS, and Google absorbed the abuse — reCAPTCHA, device attestation, their
// own quotas. The SMS now leaves a phone on a desk with one SIM in it, and an
// Indian SIM is cut off by the carrier after a few hundred messages in a day.
// Someone hammering this endpoint does not run up a bill, they silence the
// login screen for every real user until the next day.
//
// Keyed by phone, like the verify limiter below, because that is the thing
// being abused. An IP key alone fails twice over here: most Indian mobile
// traffic arrives through carrier-grade NAT, so one key is shared by thousands
// of strangers, while an attacker simply changes address and starts again.
const otpRateLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    max: 5,
    keyGenerator: (req) => String(req.body?.phone || ipKeyGenerator(req.ip ?? "")),
    message: { message: "Too many OTP requests. Please try again after 10 minutes." },
    standardHeaders: true,
    legacyHeaders: false,
});

// Second layer, per IP: the phone limit above stops one number being spammed,
// but not one host walking through a list of numbers, which is what actually
// empties the SIM's daily allowance. Set well above the per-phone limit so a
// shared carrier NAT does not trip it — it is here to stop a script, not to
// police a household.
const otpIpLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    max: 30,
    keyGenerator: (req) => ipKeyGenerator(req.ip ?? ""),
    message: { message: "Too many OTP requests. Please try again after 10 minutes." },
    standardHeaders: true,
    legacyHeaders: false,
});

// Per-phone brute-force guard for OTP verification.
// Keyed by phone (not IP) so an attacker can't bypass it by rotating IPs.
// skipSuccessfulRequests => only wrong-OTP attempts count toward the limit,
// so legitimate users who log in on the first try are never throttled.
//
// The fallback, for a request carrying no phone at all, goes through
// ipKeyGenerator rather than req.ip directly. A bare IPv6 address is a poor
// key: a single subscriber is handed a whole /64, so each guess can come from
// a fresh address and the limit never binds. ipKeyGenerator collapses the
// subnet to one key. express-rate-limit was logging this as a validation
// error on every boot.
const verifyOtpLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    max: 5,
    keyGenerator: (req) => String(req.body?.phone || ipKeyGenerator(req.ip ?? "")),
    skipSuccessfulRequests: true,
    message: { message: "Too many incorrect OTP attempts. Please request a new code." },
    standardHeaders: true,
    legacyHeaders: false,
});

// POST /api/auth/send-otp
router.post("/send-otp", otpIpLimiter, otpRateLimiter, async (req, res) => {
    try {
        const { phone } = req.body;
        if (!phone) {
            return res.status(400).json({ message: "Phone number is required" });
        }

        const result = await OTPService.sendOTP(phone);
        return res.json(result);
    } catch (error: any) {
        console.error("Send OTP error:", error);
        return res.status(500).json({
            message: "Server error while sending OTP",
            error: process.env.NODE_ENV === 'development' ? error.message : undefined
        });
    }
});

// POST /api/auth/verify-otp
router.post("/verify-otp", otpRateLimiter, verifyOtpLimiter, async (req, res) => {
    try {
        const { phone, otp } = req.body;
        if (!phone || !otp) {
            return res.status(400).json({ message: "Phone and OTP are required" });
        }

        // Verify OTP
        const isValid = await OTPService.verifyOTP(phone, otp);

        if (!isValid) {
            return res.status(400).json({ message: "Invalid or expired OTP" });
        }

        // Find or create user in database
        try {
            let [user] = await db.select().from(users).where(eq(users.phone, phone)).limit(1);

            // Match the admin phone by its last 10 digits so any input format
            // (+91XXXXXXXXXX, 91XXXXXXXXXX, plain XXXXXXXXXX, with spaces)
            // is normalised to the same key. Defaults to 8087906174 when the
            // ADMIN_PHONE env var isn't set on Render.
            const normalize = (p: string) => (p || "").replace(/\D/g, "").slice(-10);
            const adminPhone = process.env.ADMIN_PHONE || "8087906174";
            const isAdmin = normalize(phone) === normalize(adminPhone) && normalize(phone).length === 10;
            if (isAdmin) console.log(`[Auth] Admin phone matched: ${normalize(phone)}`);

            if (!user) {
                const userId = crypto.randomUUID();
                const digits = phone.replace(/\D/g, '').slice(-6);
                const suffix = Math.random().toString(36).slice(2, 6);
                const username = `user_${digits}_${suffix}`;
                [user] = await db
                    .insert(users)
                    .values({
                        id: userId,
                        phone,
                        username,
                        userType: isAdmin ? 'admin' : null,
                    })
                    .returning();
            } else if (isAdmin && user.userType !== 'admin') {
                [user] = await db
                    .update(users)
                    .set({ userType: 'admin' })
                    .where(eq(users.id, user.id))
                    .returning();
            }

            const token = jwt.sign({ id: user.id, phone: user.phone }, JWT_SECRET, {
                expiresIn: SESSION_TTL,
            });

            return res.json({
                success: true,
                message: "Login successful",
                accessToken: token,
                user,
            });
        } catch (dbError: any) {
            console.error("[Auth] Database error during user creation:", dbError);
            return res.status(500).json({
                message: "Error creating user account",
                error: process.env.NODE_ENV === 'development' ? dbError.message : undefined
            });
        }
    } catch (error: any) {
        console.error("Verify OTP error:", error);
        return res.status(500).json({
            message: "Server error while verifying OTP",
            error: process.env.NODE_ENV === 'development' ? error.message : undefined
        });
    }
});

// PUT /api/auth/user-type
// GET /api/auth/terms-status — has this user already accepted the current
// terms for their role?
//
// The terms step is meant to appear exactly once, between choosing a role and
// setting up a profile. It was showing twice, because the navigator rebuilds
// when the user record changes on acceptance and drops the person back at the
// start of onboarding. Rather than chase that, the step now asks this and
// skips itself — so it cannot repeat however navigation behaves, while a
// genuine amendment still prompts, because the version changed.
router.get("/terms-status", async (req: any, res) => {
    try {
        const authHeader = req.headers["authorization"];
        const token = authHeader && authHeader.split(" ")[1];
        if (!token) return res.status(401).json({ message: "No token provided" });

        let decoded: any;
        try {
            decoded = jwt.verify(token, JWT_SECRET);
        } catch {
            return res.status(403).json({ message: "Invalid or expired token" });
        }

        const role = String(req.query.role || "");
        if (!isTermsRole(role)) {
            return res.status(400).json({ message: "role must be customer or milkman" });
        }

        const version = currentTermsVersion(role);
        const [row] = await db
            .select({ id: termsAcceptances.id, acceptedAt: termsAcceptances.acceptedAt })
            .from(termsAcceptances)
            .where(and(
                eq(termsAcceptances.userId, decoded.id),
                eq(termsAcceptances.role, role),
                eq(termsAcceptances.version, version),
            ))
            .limit(1);

        res.json({ accepted: !!row, version, acceptedAt: row?.acceptedAt ?? null });
    } catch (error) {
        console.error("Terms status error:", error);
        res.status(500).json({ message: "Server error" });
    }
});

router.put("/user-type", async (req, res) => {
    try {
        const authHeader = req.headers.authorization;
        if (!authHeader) {
            return res.status(401).json({ message: "No token provided" });
        }

        const token = authHeader.split(" ")[1];
        let decoded;
        try {
            decoded = jwt.verify(token, JWT_SECRET) as any;
        } catch (err) {
            return res.status(401).json({ message: "Invalid token" });
        }

        const { userType, termsVersion } = req.body;
        if (!isTermsRole(userType)) {
            return res.status(400).json({ message: "Invalid user type" });
        }

        // The role is only committed together with acceptance of that role's
        // terms — a user can never end up with a userType and no consent on
        // record. Stale client? Tell it to re-fetch and show the new text.
        const expectedVersion = currentTermsVersion(userType);
        if (termsVersion !== expectedVersion) {
            return res.status(409).json({
                message: "Terms version out of date. Please review the latest terms.",
                expectedVersion,
            });
        }

        const updatedUser = await db.transaction(async (tx) => {
            const [user] = await tx
                .update(users)
                .set({ userType, updatedAt: new Date() })
                .where(eq(users.id, decoded.id))
                .returning();

            if (!user) return null;

            await tx.insert(termsAcceptances).values({
                userId: user.id,
                role: userType,
                version: expectedVersion,
                ipAddress: (req.headers["x-forwarded-for"] as string)?.split(",")[0].trim()
                    || req.socket.remoteAddress
                    || null,
                userAgent: (req.headers["user-agent"] as string) || null,
            });

            return user;
        });

        if (!updatedUser) {
            return res.status(404).json({ message: "User not found" });
        }

        // Registration is only real once a role is picked — a phone-verified
        // user with no userType cannot do anything, and is exactly what the
        // daily digest counts as stranded.
        notifyOps("signup", `New ${userType}: ${updatedUser.username || updatedUser.phone || updatedUser.id}`);

        res.json({ success: true, user: updatedUser });
    } catch (error) {
        console.error("Update user type error:", error);
        res.status(500).json({ message: "Server error" });
    }
});

// GET /api/auth/user
router.get("/user", async (req, res) => {
    try {
        const authHeader = req.headers.authorization;
        if (!authHeader) {
            return res.status(401).json({ message: "No token provided" });
        }

        const token = authHeader.split(" ")[1];
        try {
            const decoded = jwt.verify(token, JWT_SECRET) as any;
            const [user] = await db
                .select()
                .from(users)
                .where(eq(users.id, decoded.id))
                .limit(1);

            if (!user) {
                return res.status(401).json({ message: "User not found" });
            }

            res.json({ success: true, user });
        } catch (err) {
            return res.status(401).json({ message: "Invalid token" });
        }
    } catch (error) {
        console.error("Get user error:", error);
        res.status(500).json({ message: "Server error" });
    }
});

// POST /api/auth/profile
// Saves FCM token and updates profile data
router.post("/profile", async (req, res) => {
    try {
        const authHeader = req.headers.authorization;
        if (!authHeader) {
            return res.status(401).json({ message: "No token provided" });
        }

        const token = authHeader.split(" ")[1];
        let decoded: any;
        try {
            decoded = jwt.verify(token, JWT_SECRET);
        } catch (err) {
            return res.status(401).json({ message: "Invalid token" });
        }

        const { fcmToken, ...profileData } = req.body;
        const userId = decoded.id;

        const updateData: any = { ...profileData, updatedAt: new Date() };
        if (fcmToken) {
            updateData.fcmToken = fcmToken;
        }

        const [updatedUser] = await db
            .update(users)
            .set(updateData)
            .where(eq(users.id, userId))
            .returning();

        if (!updatedUser) {
            return res.status(404).json({ message: "User not found" });
        }

        res.json({ success: true, user: updatedUser });
    } catch (error) {
        console.error("Profile update error:", error);
        res.status(500).json({ message: "Server error" });
    }
});

// DELETE /api/auth/account
// Self-service account deletion (required for Google Play data-deletion policy).
// Permanently removes the authenticated user and all their related data.
router.delete("/account", async (req, res) => {
    try {
        const authHeader = req.headers.authorization;
        if (!authHeader) return res.status(401).json({ message: "No token provided" });
        const token = authHeader.split(" ")[1];
        let decoded: any;
        try {
            decoded = jwt.verify(token, JWT_SECRET);
        } catch (err) {
            return res.status(401).json({ message: "Invalid token" });
        }
        const ok = await deleteUserAndData(decoded.id);
        if (!ok) return res.status(404).json({ success: false, message: "User not found" });
        res.json({ success: true, message: "Your account and all related data have been deleted." });
    } catch (error) {
        console.error("Account deletion error:", error);
        res.status(500).json({ success: false, message: "Failed to delete account" });
    }
});

// POST /api/auth/logout
router.post("/logout", (req, res) => {
    res.json({ success: true, message: "Logged out successfully" });
});

export default router;
