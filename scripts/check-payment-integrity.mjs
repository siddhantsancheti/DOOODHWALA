// The money path: who decides what a payment is worth, and which bill it pays.
//   node scripts/check-payment-integrity.mjs
//
// A Razorpay signature proves that *a* payment was made. It says nothing about
// the amount and nothing about what the amount was for. Both of those used to
// come from the request body, which meant a customer could open a one-rupee
// order against a fifteen-hundred-rupee bill, pay it, and have /verify write
// "paid" using the bill's own total — the database settled in full, the money
// 1,499 short, and nothing anywhere logged as wrong.
//
// So: the server picks the amount (from the bill) and the server picks the bill
// (from the order row it wrote before any money moved). The client hands back a
// signature and nothing else that matters. These assertions keep it that way,
// because the failure is silent — every screen says the bill is paid.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(root, f), 'utf8').replace(/\r\n/g, '\n');

let checks = 0;
const present = (text, needle, why) => {
    checks++;
    assert.ok(text.includes(needle), `${why} ("${needle}" is missing)`);
};
const absent = (text, needle, why) => {
    checks++;
    assert.ok(!text.includes(needle), `${why} ("${needle}" is back)`);
};

const payments = read('server/paymentRoutes.ts');

// Slice one handler out, so "no client amount here" means here and not merely
// somewhere else in a 900-line file.
const handler = (startsWith) => {
    const from = payments.indexOf(startsWith);
    assert.ok(from !== -1, `cannot find the handler starting "${startsWith}"`);
    const next = payments.indexOf('\nrouter.', from + startsWith.length);
    return payments.slice(from, next === -1 ? payments.length : next);
};

// ── 1. create-order: the amount comes from the bill ──────────────────────────
const createOrder = handler('router.post("/razorpay/create-order"');

absent(createOrder, 'const { amount',
    'create-order is reading the amount out of the request again — a client can name its own price');
absent(createOrder, 'req.body.amount',
    'create-order is reading the amount out of the request again — a client can name its own price');
absent(createOrder, 'req.body?.amount',
    'create-order is reading the amount out of the request again — a client can name its own price');
present(createOrder, 'Number(bill.totalAmount) * 100',
    'create-order no longer prices the order from the bill');
present(createOrder, 'bill.status === "paid"',
    'create-order will open a second order against a bill that is already paid');
present(createOrder, 'partyUserIds(',
    'create-order no longer checks the payer is a party to the bill — anyone could open an order against anyone\'s bill');
present(createOrder, 'status: "pending"',
    'create-order no longer records the order before payment, so /verify has nothing to trust about which bill it was for');
present(createOrder, 'razorpayOrderId: order.id',
    'the recorded order is not linked to the Razorpay order id, so /verify cannot find it');

// ── 2. verify: the bill comes from that record, not from the caller ──────────
const verify = handler('router.post("/razorpay/verify"');

absent(verify, 'req.body.orderId',
    'verify is taking the bill from the request again — a valid signature for a cheap order would settle an expensive bill');
present(verify, 'eq(payments.razorpayOrderId, razorpay_order_id)',
    'verify no longer resolves the bill from the order row written at create-order time');
present(verify, 'partyUserIds(',
    'verify no longer checks the payer is a party to the bill');
present(verify, 'verifiedAmount = bill.totalAmount',
    'verify no longer records the bill\'s own total as the amount received');
present(verify, 'signatureMatches(',
    'verify no longer checks the Razorpay signature');

// ── 3. the webhook fallback settles for the full amount or not at all ────────
present(payments, 'Math.round(Number(paidAmount) * 100) < Math.round(Number(bill.totalAmount) * 100)',
    'the webhook will mark a bill paid for less than it is worth');
present(payments, 'const paidAmount = paymentEntity?.amount ? (paymentEntity.amount / 100).toFixed(2) : null',
    'an event with no captured figure reports 0.00 again, which the short-payment guard would read as a short payment');

// ── 4. the COD OTP is not free to guess ──────────────────────────────────────
present(payments, 'router.post("/cod/verify-otp", codOtpLimiter',
    'the COD OTP check has no attempt limit — six digits is a short walk without one');

// ── 5. every "pay now" in the app names its bill ─────────────────────────────
// CheckoutScreen invents ORDER_<timestamp> when no orderId arrives, and that
// matches no bill: the customer pays, /verify finds nothing to settle, and the
// bill stays unpaid with a payment recorded against nothing.
for (const file of [
    'mobile-app/src/screens/ChatScreen.tsx',
    'mobile-app/src/components/ChatComponent.tsx',
    'mobile-app/src/screens/customer/BillsScreen.tsx',
    'mobile-app/src/screens/customer/YDPageScreen.tsx',
]) {
    const src = read(file);
    for (const nav of src.split("navigate('Checkout'").slice(1)) {
        checks++;
        assert.ok(nav.slice(0, 400).includes('BILL_'),
            `${file}: a Checkout navigation does not say which bill it is paying — the payment will not settle anything`);
    }
}

// ── 6. the short-payment comparison itself ───────────────────────────────────
// Decimal money arrives as a string and 14.9 * 100 is 1489.9999999999998, so the
// comparison rounds to paise on both sides before it decides anything.
const isShort = (paid, total) =>
    paid !== null && Math.round(Number(paid) * 100) < Math.round(Number(total) * 100);

checks++; assert.equal(isShort('1.00', '1500.00'), true, 'a one-rupee payment on a 1500 bill must read as short');
checks++; assert.equal(isShort('1500.00', '1500.00'), false, 'paying in full must not read as short');
checks++; assert.equal(isShort('1500.01', '1500.00'), false, 'overpaying must not read as short');
checks++; assert.equal(isShort('14.90', '14.90'), false, 'exact payment of a value that floats badly must not read as short');
checks++; assert.equal(isShort('1499.99', '1500.00'), true, 'one paise short is still short');
checks++; assert.equal(isShort(null, '1500.00'), false, 'an event with no captured figure must not be treated as a short payment');

console.log(`check-payment-integrity: ${checks} assertions passed`);
