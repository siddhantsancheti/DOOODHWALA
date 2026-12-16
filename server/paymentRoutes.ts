import { Router } from "express";
import { db } from "./db";
import { bills, payments, customers, chatMessages, notifications, familyChatMembers, milkmen, users } from "@shared/schema";
import { eq, desc, and, isNull, inArray, or } from "drizzle-orm";
import Razorpay from "razorpay";
import crypto from "crypto";
import { BillingService } from "./services/billingService";
import { type AuthRequest } from "./middleware/auth";
import { callerIdentities, isSelfMilkman } from "./services/access";
import { broadcast } from "./websocket";
import { partyUserIds } from "./services/wsParties";
import { sendPushNotification } from "./services/fcmService";
import { notifyUsers } from "./services/notify";
import { renderInvoiceHtml, renderOrderHistoryHtml } from "./services/invoiceHtml";
import { notifyOps, rs } from "./services/ops";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";

const router = Router();

/**
 * A COD OTP is six digits, and it is checked against the stored value with no
 * attempt counter of its own - so without a limit the whole space is walkable
 * from one phone. Keyed on the bill, because that is what an attacker targets;
 * the IP is only the fallback for a request that names no bill.
 */
const codOtpLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    max: 5,
    keyGenerator: (req) => String(req.body?.orderId || ipKeyGenerator(req.ip ?? "")),
    message: { success: false, message: "Too many attempts. Please try again after 10 minutes." },
    standardHeaders: true,
    legacyHeaders: false,
});

/**
 * Compare two hex signatures without leaking where they first differ.
 *
 * `a === b` on strings stops at the first mismatched byte, so how long it takes
 * depends on how much of the signature was right. That is enough, in principle,
 * to recover a valid signature a byte at a time — and these two comparisons are
 * the only thing standing between a forged request and a bill marked paid.
 */
function signatureMatches(expected: string, received: string | undefined): boolean {
    if (!received || expected.length !== received.length) return false;
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(received));
}

// Push a real-time "bill paid" event so the milkman (and the customer's other
// devices / chat "Pay Now" card) update instantly, and notify the milkman.
async function notifyBillPaid(bill: any, paidByUserId: string | null) {
    // Here rather than at each call site: COD verification and the Razorpay
    // webhook are both real settlement paths, and both route through this.
    notifyOps("money",
        `Bill #${bill.id} paid — ${rs(bill.totalAmount)}`
        + ` (fee ${rs(bill.customerFeeAmount)}, commission ${rs(bill.vendorCommissionAmount)})`
    );
    try {
        const targets = await partyUserIds({
            customerId: bill.customerId,
            milkmanId: bill.milkmanId,
            familyChatId: bill.familyChatId,
        });
        broadcast({
            type: "bill_paid",
            billId: bill.id,
            customerId: bill.customerId ?? null,
            milkmanId: bill.milkmanId ?? null,
            familyChatId: bill.familyChatId ?? null,
            amount: bill.totalAmount,
            paidBy: paidByUserId,
        }, targets);
        if (bill.milkmanId) {
            const mk = await db.query.milkmen.findFirst({ where: eq(milkmen.id, bill.milkmanId) });
            if (mk?.userId) {
                await db.insert(notifications).values({
                    userId: mk.userId,
                    title: "Payment Received",
                    message: `A bill of ₹${bill.totalAmount} has been paid.`,
                    type: "payment",
                    relatedId: bill.id,
                    isRead: false,
                });
                const mkUser = await db.query.users.findFirst({ where: eq(users.id, mk.userId) });
                if (mkUser?.fcmToken) {
                    await sendPushNotification(
                        mkUser.fcmToken,
                        "Payment Received 💰",
                        `A bill of ₹${bill.totalAmount} has been paid.`,
                        { type: "bill_paid", billId: String(bill.id) }
                    );
                }
            }

            // The payer gets a receipt too. Only the milkman was told, so a
            // customer had no confirmation their money had actually landed —
            // which is the moment people most want reassurance.
            const payerIds: (string | null | undefined)[] = [];
            if (bill.familyChatId) {
                const members = await db
                    .select({ userId: familyChatMembers.userId })
                    .from(familyChatMembers)
                    .where(eq(familyChatMembers.chatId, bill.familyChatId));
                payerIds.push(...members.map((m) => m.userId));
            } else if (bill.customerId) {
                const cust = await db.query.customers.findFirst({
                    where: eq(customers.id, bill.customerId),
                });
                payerIds.push(cust?.userId);
            }
            await notifyUsers(
                payerIds,
                "Payment successful",
                `Your bill of ₹${bill.totalAmount} is paid. Thank you!`,
                { type: "bill_paid", relatedId: bill.id },
            );
        }
    } catch (e) {
        console.error("notifyBillPaid failed:", e);
    }
}

// Initialize Payment Gateways — conditionally to avoid crashes when keys are missing
let razorpay: Razorpay | null = null;
if (process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET) {
    razorpay = new Razorpay({
        key_id: process.env.RAZORPAY_KEY_ID,
        key_secret: process.env.RAZORPAY_KEY_SECRET,
    });
} else {
    console.warn("Razorpay keys missing — payment endpoints will return 503.");
}

// Helper to calculate total from chat messages (reusing logic)
const calculatePendingTotal = async (milkmanId: number) => {
    const pendingBills = await db
        .select()
        .from(bills)
        .where(
            and(
                eq(bills.milkmanId, milkmanId),
                eq(bills.status, "pending")
            )
        );
    return pendingBills.reduce((sum, bill) => sum + parseFloat(bill.totalAmount), 0);
};

// GET /api/bills/milkman
router.get("/milkman", async (req: AuthRequest, res) => {
    try {
        // Derived from the token, not the query string: a milkman's bill history
        // is their whole revenue book plus every customer's name and amount.
        // The query param is still accepted from older clients but ignored.
        const me = await callerIdentities(req);
        const milkmanId = me.milkmanId;
        if (!milkmanId) return res.status(403).json({ message: "Not a milkman account" });

        const milkmanBills = await db
            .select()
            .from(bills)
            .where(eq(bills.milkmanId, milkmanId))
            .orderBy(desc(bills.createdAt));

        res.json(milkmanBills);
    } catch (error) {
        console.error("Get milkman bills error:", error);
        res.status(500).json({ message: "Server error" });
    }
});

// POST /api/bills/generate
router.post("/generate", async (req: AuthRequest, res) => {
    try {
        // Billing is a write that posts a bill message into every customer's
        // chat, so the milkman comes from the token. Taking it from the body
        // let anyone raise bills in someone else's name.
        const me = await callerIdentities(req);
        const milkmanId = me.milkmanId;
        if (!milkmanId) return res.status(403).json({ message: "Not a milkman account" });

        await BillingService.generateBillsForMilkman(milkmanId);
        
        res.json({ success: true, message: "Bills generated successfully" });
    } catch (error) {
        console.error("Generate bills error:", error);
        res.status(500).json({ message: "Server error" });
    }
});

// GET /api/bills/:id/invoice — the customer's downloadable bill.
//
// Returns a complete HTML document. The app prints it to PDF and offers it to
// share or save; the web client can print the same markup. Rendering it here
// rather than in each client means one definition of what a bill looks like,
// and one place where the platform fee is shown as its own line — which
// clause 8.7 of the customer terms requires.
router.get("/:id/history", async (req: AuthRequest, res) => {
    return renderBillDocument(req, res, "history");
});

router.get("/:id/invoice", async (req: AuthRequest, res) => {
    return renderBillDocument(req, res, "invoice");
});

async function renderBillDocument(req: AuthRequest, res: any, kind: "invoice" | "history") {
    try {
        const billId = parseInt(req.params.id);
        if (isNaN(billId)) return res.status(400).json({ message: "Invalid bill id" });

        const [bill] = await db.select().from(bills).where(eq(bills.id, billId)).limit(1);
        if (!bill) return res.status(404).json({ message: "Bill not found" });

        // Only the people on this bill may read it — the household that owes it
        // and the milkman owed. A bill carries a home address and a month of
        // buying habits.
        const parties = await partyUserIds({
            customerId: bill.customerId,
            milkmanId: bill.milkmanId,
            familyChatId: bill.familyChatId,
        });
        const me = await callerIdentities(req);
        if (!me.isAdmin && !(req.user?.id && parties.includes(req.user.id))) {
            return res.status(403).json({ message: "Not your bill" });
        }

        // Whose bill it is: the named customer, or the household's primary.
        let customer: any = null;
        if (bill.customerId != null) {
            customer = await db.query.customers.findFirst({ where: eq(customers.id, bill.customerId) });
        } else if (bill.familyChatId != null) {
            const [member] = await db
                .select({ userId: familyChatMembers.userId })
                .from(familyChatMembers)
                .where(eq(familyChatMembers.chatId, bill.familyChatId))
                .limit(1);
            if (member?.userId) {
                customer = await db.query.customers.findFirst({ where: eq(customers.userId, member.userId) });
            }
        }

        const supplier = await db.query.milkmen.findFirst({ where: eq(milkmen.id, bill.milkmanId) });

        const html = kind === "history"
            ? renderOrderHistoryHtml({
                bill,
                customerName: customer?.name,
                customerAddress: customer?.address,
                customerPhone: customer?.phone,
                customerId: customer?.id,
                supplierName: supplier?.businessName,
            })
            : renderInvoiceHtml({
                bill,
                customerName: customer?.name,
                customerAddress: customer?.address,
                customerPhone: customer?.phone,
                customerId: customer?.id,
                supplierName: supplier?.businessName,
                supplierAddress: supplier?.address,
                supplierPhone: supplier?.phone,
            });

        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.send(html);
    } catch (error) {
        console.error(`Bill ${kind} render error:`, error);
        res.status(500).json({ message: "Could not build the document" });
    }
}

// GET /api/payments/cod/pending — cash the signed-in milkman is waiting to collect.
//
// This returned a hardcoded empty array, left in as a stub "to stop the UI from
// breaking". It stopped the UI breaking by making the feature do nothing: the
// milkman's Accept Payments tile read 0 while real COD payments sat pending, so
// there was no way to collect the money a customer had chosen to pay in cash.
router.get("/cod/pending", async (req: AuthRequest, res) => {
    try {
        const me = await callerIdentities(req);
        if (me.milkmanId == null) return res.json([]);

        const rows = await db
            .select({
                id: payments.id,
                orderId: payments.orderId,
                amount: payments.amount,
                customerId: payments.customerId,
                customerName: customers.name,
                customerPhone: customers.phone,
                createdAt: payments.createdAt,
            })
            .from(payments)
            .leftJoin(customers, eq(payments.customerId, customers.id))
            .where(and(
                eq(payments.milkmanId, me.milkmanId),
                eq(payments.paymentMethod, "cod"),
                eq(payments.status, "pending"),
            ))
            .orderBy(desc(payments.createdAt));

        // One entry per bill. A customer who tapped "pay by cash" more than once
        // has several pending rows carrying the same debt, and showing each of
        // them would read as several separate amounts owed.
        const seen = new Set<string>();
        const unique = rows.filter((r) => {
            if (seen.has(r.orderId)) return false;
            seen.add(r.orderId);
            return true;
        });

        res.json(unique);
    } catch (error) {
        console.error("Get COD pending error:", error);
        res.status(500).json({ message: "Server error" });
    }
});

// POST /api/payments/cod/verify-otp
router.post("/cod/verify-otp", codOtpLimiter, async (req, res) => {
    try {
        const { otp, orderId } = req.body; // orderId is BILL_XX
        const user = (req as any).user;

        if (!otp || !orderId) return res.status(400).json({ message: "OTP and Order ID required" });

        if (!orderId.startsWith('BILL_')) {
            return res.status(400).json({ message: "Invalid order ID format" });
        }
        const billId = parseInt(orderId.replace('BILL_', ''));

        // 1. Find the PENDING COD payment created for this bill and validate the OTP.
        const [pending] = await db.select().from(payments)
            .where(and(
                eq(payments.orderId, orderId),
                eq(payments.paymentMethod, "cod"),
                eq(payments.status, "pending"),
            ))
            .orderBy(desc(payments.createdAt))
            .limit(1);

        if (!pending) {
            return res.status(400).json({ message: "No pending COD payment found for this bill." });
        }
        const details: any = pending.paymentDetails || {};
        if (!details.codOtp || String(details.codOtp) !== String(otp).trim()) {
            return res.status(400).json({ success: false, message: "Incorrect OTP." });
        }
        if (details.expiresAt && new Date(details.expiresAt) < new Date()) {
            return res.status(400).json({ success: false, message: "OTP expired. Please regenerate." });
        }

        // 2. Mark the bill paid (authoritative amount from the bill) + complete payment.
        const [paidBill] = await db.select().from(bills).where(eq(bills.id, billId)).limit(1);
        if (paidBill) {
            // Authorization: only the bill's dairyman / customer / group member may
            // confirm a COD settlement (the OTP is the second factor).
            const parties = await partyUserIds({ customerId: paidBill.customerId, milkmanId: paidBill.milkmanId, familyChatId: paidBill.familyChatId });
            if (user?.id && parties.length && !parties.includes(user.id)) {
                return res.status(403).json({ success: false, message: "Not authorized for this bill." });
            }
        }
        const settledAmount = paidBill?.totalAmount || pending.amount || "0.00";

        await db.update(bills)
            .set({ status: "paid", paidAt: new Date(), paidBy: user.id })
            .where(eq(bills.id, billId));

        await db.update(payments)
            .set({
                status: "completed",
                amount: settledAmount,
                paymentDetails: { ...details, verified: true, verifiedAt: new Date().toISOString() },
            })
            .where(eq(payments.id, pending.id));

        // Real-time: notify milkman + customer that the COD bill is settled.
        if (paidBill) await notifyBillPaid(paidBill, user.id);

        return res.json({ success: true, message: "COD payment verified and Bill updated." });
    } catch (error) {
        console.error("Verify COD OTP error:", error);
        res.status(500).json({ message: "Server error" });
    }
});

// --- Consolidated Bill Routes ---

// GET /api/bills/consolidated/:milkmanId
router.get("/consolidated/:milkmanId", async (req: AuthRequest, res) => {
    try {
        const milkmanId = parseInt(req.params.milkmanId);
        if (isNaN(milkmanId)) {
            return res.status(400).json({ message: "Invalid milkman ID" });
        }

        if (!(await isSelfMilkman(req, milkmanId))) {
            return res.status(403).json({ message: "Not authorized" });
        }

        // Get all pending bills for this milkman
        const results = await db
            .select()
            .from(bills)
            .leftJoin(customers, eq(bills.customerId, customers.id))
            .where(
                and(
                    eq(bills.milkmanId, milkmanId),
                    eq(bills.status, "pending")
                )
            );

        if (results.length === 0) {
            return res.json(null);
        }

        const totalAmount = results.reduce((sum, row) => sum + parseFloat(row.bills.totalAmount), 0);

        const ordersByMemberMap: Record<number, any> = {};

        results.forEach(row => {
            const bill = row.bills;
            const customer = row.customers;

            if (!bill.customerId) return;
            const cId = bill.customerId;

            if (!ordersByMemberMap[cId]) {
                ordersByMemberMap[cId] = {
                    memberId: cId,
                    memberName: customer?.name || "Unknown",
                    memberTotal: 0,
                    orders: []
                };
            }

            ordersByMemberMap[cId].memberTotal += parseFloat(bill.totalAmount);

            const items = bill.items as any[];
            if (items && Array.isArray(items)) {
                items.forEach((item: any) => {
                    ordersByMemberMap[cId].orders.push({
                        date: bill.createdAt ? new Date(bill.createdAt).toISOString() : new Date().toISOString(),
                        items: [{
                            product: item.product || "Milk",
                            quantity: item.quantity,
                            price: item.price
                        }]
                    });
                });
            }
        });

        const ordersByMember = Object.values(ordersByMemberMap);

        res.json({
            milkmanId,
            totalAmount: totalAmount.toFixed(2),
            memberCount: ordersByMember.length,
            month: new Date().toLocaleString('default', { month: 'long', year: 'numeric' }),
            ordersByMember
        });
    } catch (error) {
        console.error("Get consolidated bill error:", error);
        res.status(500).json({ message: "Server error" });
    }
});

// POST /api/bills/consolidated/:milkmanId/generate
router.post("/consolidated/:milkmanId/generate", async (req: AuthRequest, res) => {
    try {
        const milkmanId = parseInt(req.params.milkmanId);

        // Authorization: only the milkman themselves may generate their bills.
        const [mk] = await db.select().from(milkmen).where(eq(milkmen.userId, req.user!.id)).limit(1);
        if (!mk || mk.id !== milkmanId) {
            return res.status(403).json({ message: "Not authorized." });
        }

        await BillingService.generateBillsForMilkman(milkmanId);

        res.redirect(307, `/api/bills/consolidated/${milkmanId}`);

    } catch (error) {
        console.error("Generate consolidated bill error:", error);
        res.status(500).json({ message: "Server error" });
    }
});

// Deleted duplicate route mapping for bills/customer to prevent nesting conflicts.

// GET /api/bills/list — all bills for the authenticated customer, newest first.
// Each bill is enriched with a display month/year and a computed totalQuantity.
router.get("/list", async (req: AuthRequest, res) => {
    try {
        const [customer] = await db
            .select()
            .from(customers)
            .where(eq(customers.userId, req.user!.id))
            .limit(1);

        if (!customer) {
            return res.status(404).json({ message: "Customer profile not found" });
        }

        // Individual bills for this customer + combined bills for any household
        // group the caller belongs to (so any member sees & can pay the group bill).
        const memberships = await db
            .select()
            .from(familyChatMembers)
            .where(eq(familyChatMembers.userId, req.user!.id));
        const groupIds = memberships.map((m) => m.chatId);

        const customerBills = await db
            .select()
            .from(bills)
            .where(
                groupIds.length > 0
                    ? or(eq(bills.customerId, customer.id), inArray(bills.familyChatId, groupIds))
                    : eq(bills.customerId, customer.id),
            )
            .orderBy(desc(bills.createdAt));

        const monthNames = ['', 'January', 'February', 'March', 'April', 'May', 'June',
            'July', 'August', 'September', 'October', 'November', 'December'];

        const enriched = customerBills.map((b) => {
            const [year, month] = (b.billMonth || '').split('-');
            const items = Array.isArray(b.items) ? (b.items as any[]) : [];
            const totalQuantity = items.reduce((sum, it) => sum + (parseFloat(it.quantity) || 0), 0);
            return {
                ...b,
                month: monthNames[parseInt(month)] || b.billMonth || '',
                year: year || '',
                totalQuantity,
                isGroupBill: b.familyChatId != null,
            };
        });

        res.json(enriched);
    } catch (error) {
        console.error("Get customer bill list error:", error);
        res.status(500).json({ message: "Server error" });
    }
});

// GET /api/bills/current (Current month bill for the logged in customer)
router.get("/current", async (req: AuthRequest, res) => {
    try {
        const userId = req.user!.id;

        const [customer] = await db
            .select()
            .from(customers)
            .where(eq(customers.userId, userId))
            .limit(1);

        if (!customer) {
            return res.status(404).json({ message: "Customer profile not found" });
        }

        // We fetch the latest pending bill or formulate one.
        const [currentBill] = await db
            .select()
            .from(bills)
            .where(
                and(
                    eq(bills.customerId, customer.id),
                    eq(bills.status, "pending")
                )
            )
            .orderBy(desc(bills.createdAt))
            .limit(1);

        if (!currentBill) {
            return res.json({ totalOrders: 0, totalQuantity: "0L", totalAmount: "0", discount: "0" });
        }

        // Calculate discount assuming 5% loyalty discount logic
        const discountAmount = (parseFloat(currentBill.totalAmount) * 0.05).toFixed(2);
        
        res.json({
            ...currentBill,
            totalQuantity: currentBill.items ? `${(currentBill.items as any[]).reduce((sum, item) => sum + (parseFloat(item.quantity) || 0), 0)}L` : "0L",
            discount: discountAmount
        });

    } catch (error) {
        console.error("Get current bills error:", error);
        res.status(500).json({ message: "Server error" });
    }
});

// GET /api/bills/customer/:customerId OR /api/payments/customer/:customerId
router.get("/customer/:customerId", async (req: AuthRequest, res) => {
    try {
        const customerId = parseInt(req.params.customerId);

        // Authorization: the caller must own this customer profile, or be a
        // dairyman (milkmen can view their customers' bills/payments).
        const [cust] = await db.select().from(customers).where(eq(customers.id, customerId)).limit(1);
        const [callerMilkman] = await db.select().from(milkmen).where(eq(milkmen.userId, req.user!.id)).limit(1);
        const ownsCustomer = cust && cust.userId === req.user!.id;
        if (!ownsCustomer && !callerMilkman) {
            return res.status(403).json({ message: "Not authorized." });
        }

        if (req.baseUrl.includes('bills')) {
            const customerBills = await db
                .select()
                .from(bills)
                .where(eq(bills.customerId, customerId))
                .orderBy(desc(bills.createdAt));
            return res.json(customerBills);
        }

        const customerPayments = await db
            .select()
            .from(payments)
            .where(eq(payments.customerId, customerId))
            .orderBy(desc(payments.createdAt));

        res.json(customerPayments);
    } catch (error) {
        console.error("Get customer payments/bills error:", error);
        res.status(500).json({ message: "Server error" });
    }
});


// --- Payment Gateway Routes ---

// Razorpay: Create Order
router.post("/razorpay/create-order", async (req, res) => {
    try {
        if (!razorpay) {
            return res.status(503).json({ message: "Razorpay is not configured. Contact support." });
        }

        const payerUserId = (req as any).user?.id;
        if (!payerUserId) {
            return res.status(401).json({ message: "Unauthorized" });
        }

        // The amount comes from the bill, never from the request. /verify marks
        // a bill paid for bill.totalAmount, so a client that could name its own
        // figure would open a one-rupee order against a fifteen-hundred-rupee
        // bill, pay it, and leave the database saying settled in full.
        const internalOrderId = String(req.body?.orderId ?? "");
        const billId = internalOrderId.startsWith("BILL_") ? Number(internalOrderId.slice(5)) : NaN;
        if (!Number.isInteger(billId) || billId <= 0) {
            return res.status(400).json({ message: "A bill is needed to start a payment." });
        }

        const [bill] = await db.select().from(bills).where(eq(bills.id, billId)).limit(1);
        if (!bill) {
            return res.status(404).json({ message: "Bill not found." });
        }
        if (bill.status === "paid") {
            return res.status(409).json({ message: "This bill is already paid." });
        }

        // Only a party to the bill may open a payment against it.
        const parties = await partyUserIds({ customerId: bill.customerId, milkmanId: bill.milkmanId, familyChatId: bill.familyChatId });
        if (parties.length && !parties.includes(payerUserId)) {
            return res.status(403).json({ message: "Not authorized for this bill." });
        }

        const amountPaise = Math.round(Number(bill.totalAmount) * 100);
        if (!Number.isFinite(amountPaise) || amountPaise < 100) {
            return res.status(400).json({ message: "This bill is too small to pay online." });
        }

        // internalOrderId + payerUserId ride along in notes so the webhook can
        // settle the bill even if the client never returns to call /verify
        // (app closed, or the network dropped after payment).
        const order = await razorpay.orders.create({
            amount: amountPaise,
            currency: "INR",
            receipt: internalOrderId,
            notes: {
                description: String(req.body?.description || "Dooodhwala Payment"),
                internalOrderId,
                payerUserId: String(payerUserId),
            },
        });

        // Record the order before a rupee moves, so /verify and the webhook can
        // both tell which bill this razorpay_order_id belongs to without asking
        // the client. A signature proves a payment happened; it says nothing
        // about what it was for.
        await db.insert(payments).values({
            orderId: internalOrderId,
            userId: payerUserId,
            amount: bill.totalAmount,
            status: "pending",
            paymentMethod: "razorpay",
            razorpayOrderId: order.id,
            paymentDetails: { openedAt: new Date().toISOString() },
        });

        res.json({
            success: true,
            razorpayOrderId: order.id,
            amount: amountPaise,
            key: process.env.RAZORPAY_KEY_ID
        });

    } catch (error) {
        console.error("Razorpay create order error:", error);
        res.status(500).json({ message: "Payment initialization failed" });
    }
});

// Razorpay: Verify Payment
router.post("/razorpay/verify", async (req, res) => {
    try {
        const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

        if (!process.env.RAZORPAY_KEY_SECRET) {
            console.error("RAZORPAY_KEY_SECRET is missing");
            return res.status(500).json({ message: "Server configuration error" });
        }

        const body = razorpay_order_id + "|" + razorpay_payment_id;
        const expectedSignature = crypto
            .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
            .update(body.toString())
            .digest("hex");

        const isValid = signatureMatches(expectedSignature, razorpay_signature);

        if (isValid) {
            // Idempotency: check if payment already recorded
            const existingPayment = await db
                .select()
                .from(payments)
                .where(eq(payments.razorpayPaymentId, razorpay_payment_id));

            if (existingPayment.length > 0) {
                return res.json({ success: true, message: "Payment already verified" });
            }

            const user = (req as any).user;
            const userId = user?.id ?? null;

            // Which bill this settles is decided by the order we opened, not by
            // the request. The signature only proves that *a* payment was made:
            // a caller who names the bill could pay a ten-rupee order and then
            // point the result at a fifteen-hundred-rupee one.
            const [opened] = await db
                .select()
                .from(payments)
                .where(and(
                    eq(payments.razorpayOrderId, razorpay_order_id),
                    eq(payments.paymentMethod, "razorpay"),
                ))
                .orderBy(desc(payments.createdAt))
                .limit(1);

            let internalOrderId: string | undefined = opened?.orderId;
            if (!internalOrderId && razorpay) {
                // Orders opened before that record existed: ask Razorpay, which
                // holds the notes set at creation.
                try {
                    const ord: any = await razorpay.orders.fetch(razorpay_order_id);
                    internalOrderId = ord?.notes?.internalOrderId || ord?.receipt;
                } catch { /* best effort */ }
            }

            let verifiedAmount = opened?.amount ?? "0.00";
            const billId = internalOrderId?.startsWith("BILL_") ? Number(internalOrderId.slice(5)) : NaN;

            if (Number.isInteger(billId) && billId > 0) {
                const [bill] = await db.select().from(bills).where(eq(bills.id, billId)).limit(1);
                if (bill) {
                    // Authorization: only a party to the bill (the customer, a
                    // household-group member, or the milkman) may settle it.
                    const parties = await partyUserIds({ customerId: bill.customerId, milkmanId: bill.milkmanId, familyChatId: bill.familyChatId });
                    if (userId && parties.length && !parties.includes(userId)) {
                        return res.status(403).json({ success: false, message: "Not authorized for this bill." });
                    }
                    verifiedAmount = bill.totalAmount;
                    if (bill.status !== "paid") {
                        await db.update(bills)
                            .set({ status: "paid", paidAt: new Date(), paidBy: userId })
                            .where(eq(bills.id, billId));
                        // Real-time: tell the milkman + customer the bill is paid.
                        await notifyBillPaid(bill, userId);
                    }
                }
            }

            // Close out the row opened at create-order time; only insert a new
            // one for an order that predates that record.
            if (opened) {
                await db.update(payments)
                    .set({
                        status: "completed",
                        amount: verifiedAmount,
                        razorpayPaymentId: razorpay_payment_id,
                        razorpaySignature: razorpay_signature,
                        paymentDetails: { verified: true, timestamp: new Date() },
                    })
                    .where(eq(payments.id, opened.id));
            } else {
                await db.insert(payments).values({
                    userId,
                    orderId: internalOrderId || razorpay_order_id,
                    amount: verifiedAmount,
                    status: "completed",
                    paymentMethod: "razorpay",
                    razorpayOrderId: razorpay_order_id,
                    razorpayPaymentId: razorpay_payment_id,
                    razorpaySignature: razorpay_signature,
                    paymentDetails: { verified: true, timestamp: new Date() }
                });
            }

            console.log(`[Payment] Razorpay verified: ${razorpay_payment_id}, amount: ₹${verifiedAmount}`);
            res.json({ success: true, message: "Payment verified successfully" });
        } else {
            console.warn("[Payment] Invalid signature attempt:", { razorpay_order_id, razorpay_payment_id });
            res.status(400).json({ success: false, message: "Invalid payment signature" });
        }

    } catch (error) {
        console.error("Razorpay verify error:", error);
        res.status(500).json({ message: "Verification failed" });
    }
});

// Razorpay Webhook
// Fallback settlement: mark a bill paid from a verified Razorpay event, even if
// the client never returned to call /verify. Idempotent on razorpayPaymentId.
async function settleBillFromRazorpay(internalOrderId: string | undefined, razorpayOrderId: string, razorpayPaymentId: string, payerUserId: string | null, paidAmount: string | null) {
    // Idempotency: bail if this payment is already recorded (client /verify ran).
    const existing = await db.select().from(payments).where(eq(payments.razorpayPaymentId, razorpayPaymentId)).limit(1);
    if (existing.length > 0) return;

    // The row opened at create-order time is the authority on which bill this
    // order was for; the event's own notes are only a fallback for orders that
    // predate that record.
    const [opened] = await db.select().from(payments)
        .where(and(eq(payments.razorpayOrderId, razorpayOrderId), eq(payments.paymentMethod, "razorpay")))
        .orderBy(desc(payments.createdAt))
        .limit(1);

    const billRef = opened?.orderId || internalOrderId;
    if (!billRef || !billRef.startsWith("BILL_")) return;
    const billId = Number(billRef.slice(5));
    if (!Number.isInteger(billId) || billId <= 0) return;

    const [bill] = await db.select().from(bills).where(eq(bills.id, billId)).limit(1);
    if (!bill) return;

    // Never write "paid" for less than the bill is worth. The order is created
    // from bill.totalAmount, so a short capture means something upstream is
    // wrong, and settling anyway would lose the difference with no trace.
    if (paidAmount !== null && Math.round(Number(paidAmount) * 100) < Math.round(Number(bill.totalAmount) * 100)) {
        console.error(`[Webhook] Short payment on bill ${billId}: captured ${rs(paidAmount)} against ${rs(bill.totalAmount)} - left unpaid`);
        notifyOps("money", `Short payment on bill #${billId}: ${rs(paidAmount)} captured against ${rs(bill.totalAmount)}. Bill left unpaid.`);
        return;
    }

    const settledAmount = bill.totalAmount || paidAmount || "0.00";
    if (bill.status !== "paid") {
        await db.update(bills)
            .set({ status: "paid", paidAt: new Date(), paidBy: bill.paidBy ?? payerUserId })
            .where(eq(bills.id, billId));
    }
    if (opened) {
        await db.update(payments)
            .set({
                status: "completed",
                amount: settledAmount,
                razorpayPaymentId,
                paymentDetails: { via: "webhook", verified: true, timestamp: new Date() },
            })
            .where(eq(payments.id, opened.id));
    } else {
        // payments.user_id is NOT NULL, so inserting without a payer throws -
        // Razorpay then retries the event forever and every retry throws again.
        // Record what we can and shout instead of looping.
        const attributedTo = payerUserId || bill.paidBy;
        if (!attributedTo) {
            console.error(`[Webhook] Bill ${billId} settled but payment ${razorpayPaymentId} has no payer to attribute it to`);
            notifyOps("money", `Bill #${billId} marked paid from a webhook with no payer recorded - payment ${razorpayPaymentId} is unrecorded.`);
        } else {
            await db.insert(payments).values({
                userId: attributedTo,
                orderId: billRef,
                amount: settledAmount,
                status: "completed",
                paymentMethod: "razorpay",
                razorpayOrderId,
                razorpayPaymentId,
                paymentDetails: { via: "webhook", verified: true, timestamp: new Date() },
            });
        }
    }
    await notifyBillPaid({ ...bill, status: "paid" }, bill.paidBy ?? payerUserId);
    console.log(`[Webhook] Settled bill ${billId} from Razorpay payment ${razorpayPaymentId}`);
}

router.post("/razorpay/webhook", async (req, res) => {
    try {
        const secret = process.env.RAZORPAY_WEBHOOK_SECRET || process.env.RAZORPAY_KEY_SECRET;
        if (!secret) return res.status(500).send("Webhook secret missing");

        const signature = req.headers["x-razorpay-signature"] as string;
        if (!signature) return res.status(400).send("Missing signature");

        // Verify against the RAW request body bytes (Razorpay signs the raw
        // payload — re-stringifying parsed JSON is not reliable).
        const rawBody: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body));
        const expectedSignature = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
        if (!signatureMatches(expectedSignature, signature)) {
            return res.status(400).send("Invalid webhook signature");
        }

        const event = JSON.parse(rawBody.toString());

        if (event.event === "payment.captured" || event.event === "order.paid") {
            const paymentEntity = event.payload?.payment?.entity;
            const orderEntity = event.payload?.order?.entity;
            // Prefer notes/receipt from the order; fall back to fetching the order.
            let notes: any = orderEntity?.notes || paymentEntity?.notes || {};
            let internalOrderId: string | undefined = notes.internalOrderId || orderEntity?.receipt;
            const razorpayOrderId: string = orderEntity?.id || paymentEntity?.order_id;
            const razorpayPaymentId: string = paymentEntity?.id || `webhook_${razorpayOrderId}`;
            const paidAmount = paymentEntity?.amount ? (paymentEntity.amount / 100).toFixed(2) : null;

            if (!internalOrderId && razorpayOrderId && razorpay) {
                try {
                    const ord: any = await razorpay.orders.fetch(razorpayOrderId);
                    notes = ord?.notes || {};
                    internalOrderId = notes.internalOrderId || ord?.receipt;
                } catch (e) { /* best effort */ }
            }

            await settleBillFromRazorpay(internalOrderId, razorpayOrderId, razorpayPaymentId, notes.payerUserId || null, paidAmount);
        }

        res.json({ status: "ok" });
    } catch (error) {
        console.error("Razorpay webhook error:", error);
        res.status(500).send("Webhook Error");
    }
});

// Cash on Delivery: Create Order
// POST /api/payments/cod/create-order — switched off.
//
// Cash on delivery is not offered. The app no longer shows the choice, but
// every copy already installed still does, and those keep running until their
// owners update — so the refusal lives here, not only in the UI.
//
// /cod/pending and /cod/verify-otp stay open so anything already outstanding
// can still be settled. To bring cash back, restore this handler from git
// (it was removed in this commit) and put the choice back in CheckoutScreen,
// in the same release.
router.post("/cod/create-order", async (_req, res) => {
    res.status(503).json({
        success: false,
        message: "Cash on delivery is unavailable. Please pay online instead.",
    });
});

export default router;
