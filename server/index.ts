import "dotenv/config";
import express, { type Request, type Response, type NextFunction } from "express";
import helmet from "helmet";
import cors from "cors";
import rateLimit from "express-rate-limit";
import { registerRoutes } from "./routes";
import { setupVite, serveStatic, log } from "./vite";
import cron from "node-cron";
import { BillingService } from "./services/billingService";

const app = express();
app.set('trust proxy', 1);

// Security Middleware
app.use(helmet({
    contentSecurityPolicy: false, // typically disabled for Vite dev server / dynamic apps unless configured carefully
}));
// Origins that may make credentialed cross-origin requests (e.g. cookies / Authorization).
// Same-origin requests still come through here because Vite tags every asset
// with `crossorigin`, which forces the browser to send an Origin header even
// for assets served from the very same host — so the production hosts must
// be on this list or every static asset fetch will be rejected.
const allowedOrigins = [
    // The live host. It was missing, which the comment above says must never
    // happen — same-origin requests are exempt from CORS so nothing broke, but
    // the list did not describe production.
    "https://dooodhwala.duckdns.org",
    "https://dooodhwala.com",
    "https://www.dooodhwala.com",
    "http://localhost:5001",
    "http://localhost:5173",
    "http://localhost:19006",
    "http://127.0.0.1:19006",
];

app.use(cors({
    origin: function (origin, callback) {
        // No Origin header (server-to-server, curl, native mobile app, same-origin
        // navigation) — allow.
        if (!origin) return callback(null, true);
        if (allowedOrigins.includes(origin)) return callback(null, true);
        // The *.onrender.com wildcard is gone with Render itself. Trusting every
        // subdomain of a free hosting provider, with credentials: true, means
        // anyone who can deploy there is an allowed origin — and nothing has
        // run on Render since the move to this box.
        // Unknown origin: deny CORS headers, but do NOT throw. Throwing here
        // surfaces as a 500 from the JSON error handler, which is what was
        // breaking static asset loads in production.
        return callback(null, false);
    },
    credentials: true,
}));

// Rate Limiting
const limiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    // Per IP, and an Indian mobile IP is not one person: carrier-grade NAT puts
    // a whole neighbourhood of Jio or Airtel customers behind one address, so a
    // ceiling sized for a single user locks all of them out at once. This is a
    // flood guard, nothing more - what actually needs to be tight is guarded
    // where it lives (the OTP limiters in authRoutes and paymentRoutes).
    max: (process.env.NODE_ENV === 'development' || !process.env.NODE_ENV) ? 100000 : 1200,
    standardHeaders: true,
    legacyHeaders: false,
});
// Apply rate limiter only to API routes
app.use("/api", limiter);

// The Razorpay webhook must use raw body parsing for signature verification.
app.use("/api/payments/razorpay/webhook", express.raw({ type: 'application/json' }));

app.use(express.json());
app.use(express.urlencoded({ extended: false }));

// Serve uploaded files
import path from "path";
app.use("/uploads", express.static(path.join(process.cwd(), "uploads")));

app.use((req, res, next) => {
    const start = Date.now();
    const path = req.path;
    let capturedJsonResponse: Record<string, any> | undefined = undefined;

    const originalResJson = res.json;
    res.json = function (bodyJson, ...args) {
        capturedJsonResponse = bodyJson;
        return originalResJson.apply(res, [bodyJson, ...args]);
    };

    res.on("finish", () => {
        const duration = Date.now() - start;
        if (path.startsWith("/api")) {
            let logLine = `${req.method} ${path} ${res.statusCode} in ${duration}ms`;
            if (capturedJsonResponse) {
                logLine += ` :: ${JSON.stringify(capturedJsonResponse)}`;
            }

            if (logLine.length > 80) {
                logLine = logLine.slice(0, 79) + "…";
            }

            log(logLine);
        }
    });

    next();
});

(async () => {
    // Startup Environment Validation
    const requiredEnvVars = [
        "JWT_SECRET",
        "DATABASE_URL",
    ];

    const missingEnvVars = requiredEnvVars.filter(key => !process.env[key]);

    if (missingEnvVars.length > 0) {
        console.error("Critical Error: Missing required environment variables:", missingEnvVars.join(", "));
        console.error("Please set these variables in your .env file or environment.");
        process.exit(1);
    }

    // Health check for Render
    app.get("/healthz", (_req, res) => res.json({ status: "ok" }));

    const server = registerRoutes(app);

    app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
        const status = err.status || err.statusCode || 500;
        const message = err.message || "Internal Server Error";

        // Structured error response
        const errorResponse: any = {
            success: false,
            message,
        };

        // Only include stack trace in development
        if (process.env.NODE_ENV !== 'production') {
            errorResponse.error = err.stack;
        }

        // Send JSON response
        res.status(status).json(errorResponse);

        // Log the error but do not throw it to avoid crashing the server loop
        console.error(`[Error Handler] ${status} - ${message}`, err);
    });

    if (app.get("env") === "development") {
        await setupVite(app, server);
    } else {
        serveStatic(app);
    }

    // Every schedule below is pinned to IST explicitly.
    //
    // They used to be plain expressions that assumed the process ran in UTC —
    // "30 23" was written to mean 5:00 AM IST. Moving to a box whose clock is
    // Asia/Kolkata silently turned that into 11:30 PM IST, so subscription
    // orders were being raised late at night and stamped with the wrong
    // delivery date, which hid them from the milkman the morning he was
    // supposed to deliver them. Naming the timezone means the times stay right
    // wherever this runs next.
    const IST = { timezone: "Asia/Kolkata" };

    // Monthly billing — 00:30 IST on the 1st.
    //
    // Half an hour after settlement (below) deliberately: settlement closes
    // subscriptions that ended, and billing must see that already done, or a
    // final month gets billed as though the subscription were still running.
    cron.schedule("30 0 1 * *", async () => {
        console.log("Running monthly billing cron job...");
        try {
            await BillingService.generateAllMonthlyBills();
        } catch (error) {
            console.error("Error in monthly billing cron job:", error);
        }
    }, IST);

    // Schedule SMS Retry Job (Every 15 minutes)
    cron.schedule("*/15 * * * *", async () => {
        console.log("Running SMS retry job...");
        try {
            // Dynamically import to avoid circular dependencies if any, or just import at top
            const { retryFailedMessages } = await import("./gatewayRoutes");
            await retryFailedMessages();
        } catch (error) {
            console.error("Error in SMS retry job:", error);
        }
    }, IST);

    // Order reminders — every 15 minutes, firing for whichever milkmen are
    // LEAD_HOURS from their next slot. The tick length is shared with the
    // service so a reminder is neither missed nor sent twice; changing one
    // without the other is why TICK_MINUTES lives there and not here.
    cron.schedule("*/15 * * * *", async () => {
        try {
            const { sendOrderReminders } = await import("./services/orderReminder");
            const n = await sendOrderReminders();
            if (n > 0) console.log(`[orderReminder] sent ${n} reminder(s)`);
        } catch (error) {
            console.error("Error in order reminder job:", error);
        }
    }, IST);

    // Daily preset orders — on the hour, matched against the customer's chosen
    // send time. getHours() below is read in IST because the schedule is.
    cron.schedule("0 * * * *", async () => {
        const hour = new Date().getHours();
        const timeString = `${hour.toString().padStart(2, '0')}:00`;
        console.log(`Running Daily Order job for ${timeString}...`);

        try {
            // 1. Find customers with auto-send enabled and matching time
            const { customers, orders, chatMessages, milkmen } = await import("../shared/schema");
            const { db } = await import("./db");
            const { eq, and, sql } = await import("drizzle-orm");

            // Fetch potential customers (filtering by JSON in JS for simplicity or complex SQL if needed)
            // Note: In a real app, we'd use a more efficient query. Here we'll fetch active ones.
            const allCustomers = await db.select().from(customers);

            const dueCustomers = allCustomers.filter(c => {
                const preset = c.presetOrder as any;
                return preset && preset.autoSend === true && preset.scheduleTime === timeString;
            });

            console.log(`Found ${dueCustomers.length} due daily orders.`);

            for (const customer of dueCustomers) {
                const preset = customer.presetOrder as any;
                if (!preset?.items?.length) continue;

                const item = preset.items[0];

                // 2. Check if order already placed today to prevent duplicates
                // Simple check: Look for an order created today by this customer
                const todayStart = new Date();
                todayStart.setHours(0, 0, 0, 0);

                const existingOrder = await db.select().from(orders).where(
                    and(
                        eq(orders.customerId, customer.id),
                        sql`${orders.createdAt} >= ${todayStart.toISOString()}`
                    )
                ).limit(1);

                if (existingOrder.length > 0) {
                    console.log(`Skipping ${customer.name}: Order already exists for today.`);
                    continue;
                }

                // 3. Place Order
                const [milkman] = await db.select().from(milkmen).where(eq(milkmen.id, customer.assignedMilkmanId!)).limit(1);

                if (!milkman) continue;

                // Calculate price
                const dairyItems = milkman.dairyItems as any[] || [];
                const product = dairyItems.find((p: any) => p.name === item.product);
                const pricePerLiter = product ? parseFloat(product.price) : parseFloat(milkman.pricePerLiter as string); // Fallback
                const totalAmount = (parseFloat(item.quantity) * pricePerLiter).toFixed(2);

                const [newOrder] = await db.insert(orders).values({
                    customerId: customer.id,
                    milkmanId: milkman.id,
                    quantity: item.quantity,
                    pricePerLiter: pricePerLiter.toString(),
                    totalAmount: totalAmount,
                    status: "pending",
                    deliveryDate: new Date(),
                    orderedBy: customer.userId, // Assuming customer ordered it
                }).returning();

                // 4. Send Message to Chat
                const orderMessage = `Daily Order: ${item.quantity} ${item.unit} of ${item.product}`;
                const { ensureHouseholdChat } = await import("./services/households");
                await db.insert(chatMessages).values({
                    customerId: customer.id,
                    milkmanId: milkman.id,
                    familyChatId: await ensureHouseholdChat(customer.id, milkman.id),
                    senderId: customer.userId,
                    senderType: "customer",
                    message: orderMessage,
                    messageType: "order",
                    orderQuantity: item.quantity,
                    orderProduct: item.product,
                    orderTotal: totalAmount,
                });

                console.log(`Placed daily order for ${customer.name}`);
            }

        } catch (error) {
            console.error("Error in Daily Order job:", error);
        }
    }, IST);

    // Schedule Subscription Order Processing (Daily at 5:00 AM IST = 23:30 UTC previous day)
    // Subscription orders — 5:00 AM IST, before the round starts.
    cron.schedule("0 5 * * *", async () => {
        console.log("Running Subscription Order Processing...");
        try {
            const { subscriptions, customers, orders, chatMessages, milkmen } = await import("../shared/schema");
            const { db } = await import("./db");
            const { eq, and, sql } = await import("drizzle-orm");

            const now = new Date();
            // IST is UTC+5:30, so at 23:30 UTC it's 5:00 AM IST next day
            // The schedule is pinned to IST, so the clock here is already IST.
            // Adding 5.5 hours on top pushed "today" into tomorrow for any run
            // after 18:30, which broke weekly and monthly subscription matching.
            const istNow = now;
            const today = istNow.getDay(); // 0=Sun, 1=Mon, ..., 6=Sat
            const todayDate = istNow.getDate();

            // Fetch all active subscriptions
            const activeSubscriptions = await db.select().from(subscriptions).where(
                eq(subscriptions.isActive, true)
            );

            console.log(`Found ${activeSubscriptions.length} active subscriptions.`);

            for (const sub of activeSubscriptions) {
                // Check if subscription has started
                if (new Date(sub.startDate) > istNow) continue;
                // Check if subscription has ended
                if (sub.endDate && new Date(sub.endDate) < istNow) continue;

                // Check frequency
                let isDue = false;
                if (sub.frequencyType === "daily") {
                    isDue = true;
                } else if (sub.frequencyType === "weekly") {
                    const days = (sub.daysOfWeek as number[]) || [];
                    isDue = days.includes(today);
                } else if (sub.frequencyType === "monthly") {
                    // Monthly: deliver on 1st of each month (or custom days)
                    const days = (sub.daysOfWeek as number[]) || [1];
                    isDue = days.includes(todayDate);
                }

                if (!isDue) continue;

                // Prevent duplicate: check if order already placed today for this subscription
                const todayStart = new Date(istNow);
                todayStart.setHours(0, 0, 0, 0);

                const existingOrder = await db.select().from(chatMessages).where(
                    and(
                        eq(chatMessages.customerId, sub.customerId),
                        eq(chatMessages.milkmanId, sub.milkmanId),
                        sql`${chatMessages.message} LIKE ${'🔄 Subscription:%'}`,
                        sql`${chatMessages.createdAt} >= ${todayStart.toISOString()}`
                    )
                ).limit(1);

                if (existingOrder.length > 0) {
                    console.log(`Skipping subscription #${sub.id}: already processed today.`);
                    continue;
                }

                // Get customer and milkman info
                const [customer] = await db.select().from(customers).where(eq(customers.id, sub.customerId)).limit(1);
                const [milkman] = await db.select().from(milkmen).where(eq(milkmen.id, sub.milkmanId)).limit(1);
                if (!customer || !milkman) continue;

                // Calculate price
                const dairyItems = (milkman.dairyItems as any[]) || [];
                const product = dairyItems.find((p: any) => p.name === sub.productName);
                const price = sub.priceSnapshot
                    ? parseFloat(sub.priceSnapshot)
                    : (product ? parseFloat(product.price) : parseFloat(milkman.pricePerLiter as string));
                const totalAmount = (parseFloat(sub.quantity) * price).toFixed(2);

                // Create order
                await db.insert(orders).values({
                    customerId: sub.customerId,
                    milkmanId: sub.milkmanId,
                    quantity: sub.quantity,
                    pricePerLiter: price.toString(),
                    totalAmount: totalAmount,
                    status: "pending",
                    deliveryDate: new Date(),
                    orderedBy: customer.userId,
                }).returning();

                // Send chat message
                const orderMessage = `🔄 Subscription: ${sub.quantity} ${sub.unit || 'liter'} of ${sub.productName}${sub.specialInstructions ? ` (${sub.specialInstructions})` : ''}`;
                const { ensureHouseholdChat: ensureHH } = await import("./services/households");
                await db.insert(chatMessages).values({
                    customerId: sub.customerId,
                    milkmanId: sub.milkmanId,
                    familyChatId: await ensureHH(sub.customerId, sub.milkmanId),
                    senderId: customer.userId,
                    senderType: "customer",
                    message: orderMessage,
                    messageType: "order",
                    orderQuantity: sub.quantity,
                    orderProduct: sub.productName,
                    orderTotal: totalAmount,
                });

                console.log(`Subscription order placed for customer ${customer.name} - ${sub.productName}`);
            }

            console.log("Subscription processing complete.");
        } catch (error) {
            console.error("Error in Subscription Order Processing:", error);
        }
    }, IST);

    // Schedule Subscription Settlement (Midnight IST = 18:30 UTC)
    //
    // A subscription's bill goes out at the first midnight after its last
    // order, not on the calendar 1st. For a monthly subscription ending on the
    // 31st that is midnight on the 1st — the same moment the monthly cron
    // fires — but a subscription ending mid-month is now settled the same
    // night instead of the customer waiting weeks for a bill.
    // Subscription settlement — midnight IST, ahead of billing.
    cron.schedule("0 0 * * *", async () => {
        console.log("Running Subscription Settlement...");
        try {
            const { subscriptions, customers } = await import("../shared/schema");
            const { db } = await import("./db");
            const { eq, and, lte, isNotNull } = await import("drizzle-orm");

            // IST midnight: anything whose end date has now passed.
            const istNow = new Date(); // already IST — see note above
            const todayStart = new Date(istNow);
            todayStart.setHours(0, 0, 0, 0);

            const ended = await db
                .select()
                .from(subscriptions)
                .where(and(
                    eq(subscriptions.isActive, true),
                    isNotNull(subscriptions.endDate),
                    lte(subscriptions.endDate, todayStart),
                ));

            if (ended.length === 0) {
                console.log("No subscriptions ended today.");
                return;
            }

            // Close them first, so a retry cannot bill the same subscription
            // twice even if the billing step below fails partway.
            for (const sub of ended) {
                await db
                    .update(subscriptions)
                    .set({ isActive: false, updatedAt: new Date() })
                    .where(eq(subscriptions.id, sub.id));
            }

            // One bill per milkman covers every customer of theirs with
            // unbilled orders, so bill each affected milkman once.
            const milkmanIds = [...new Set(ended.map((s) => s.milkmanId))];
            for (const milkmanId of milkmanIds) {
                try {
                    await BillingService.generateBillsForMilkman(milkmanId);
                } catch (err) {
                    console.error(`Settlement billing failed for milkman ${milkmanId}:`, err);
                }
            }

            console.log(`Settled ${ended.length} subscription(s) across ${milkmanIds.length} milkman(s).`);
        } catch (error) {
            console.error("Error in Subscription Settlement:", error);
        }
    }, IST);


    const PORT = process.env.PORT || 5001;
    // Behind a reverse proxy (Caddy on the self-hosted box) set HOST=127.0.0.1
    // so the app port is not reachable from the internet even if a firewall
    // rule is opened by mistake. Defaults to all interfaces for PaaS hosts
    // that route to the container directly.
    const HOST = process.env.HOST || "0.0.0.0";
    server.listen(Number(PORT), HOST, () => {
        log(`serving on port ${PORT}`);
        log(`serving on port ${PORT}`);
        console.log("Server restarted and routes registered - Forcing Update");
    });
})();
