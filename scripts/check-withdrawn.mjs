// Four things were deliberately withdrawn. This check keeps them withdrawn.
//   node scripts/check-withdrawn.mjs
//
// 1. PAN card photos. We collect the PAN *number* — that is who we pay — but
//    never an image of the card. An uploaded government ID is a liability to
//    hold and one more hurdle at signup.
//
// 2. Cash on delivery. Online payment only, for now.
//
// 4. Stripe, in every form. There was never a Stripe account, no payment ever
//    went through it, and all five of its database columns were empty. What
//    there was: two endpoints that minted a payment intent for whatever amount
//    the caller named, an "International" tab on the web checkout, and three
//    npm packages. Razorpay is the only gateway.
//
// 3. Firebase Phone Auth on the login screen. Every verification SMS was
//    billed; login now uses our own OTP, delivered by a phone on a desk. This
//    one is the easiest to undo by accident and the most expensive — a single
//    signInWithPhoneNumber call anywhere in the app silently restarts
//    per-message billing, and nothing fails or looks wrong when it does.
//
// Both are the kind of thing that creeps back: a stray import, a re-added
// button, a server route quietly answering again. The failure that matters is
// the app offering something the business has stopped doing — a customer
// choosing cash and nobody collecting it, or a milkman asked for a photo we
// promised not to take.

import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(root, f), 'utf8').replace(/\r\n/g, '\n');

let checks = 0;
const absent = (file, needle, why) => {
    checks++;
    assert.ok(!read(file).includes(needle), `${file}: ${why} ("${needle}" is back)`);
};
const present = (file, needle, why) => {
    checks++;
    assert.ok(read(file).includes(needle), `${file}: ${why} ("${needle}" is missing)`);
};

// ── 1. No PAN card photo ─────────────────────────────────────────────────────

const SETUP = 'mobile-app/src/screens/MilkmanProfileSetupScreen.tsx';
absent(SETUP, 'panUploaded', 'the PAN photo upload is back on the milkman signup form');
absent(SETUP, 'pickAndUploadPan', 'the PAN upload helper is imported again');
absent(SETUP, 'panImagePath', 'the signup form is sending a PAN photo path again');

checks++;
assert.ok(
    !existsSync(join(root, 'mobile-app/src/lib/panUpload.ts')),
    'mobile-app/src/lib/panUpload.ts is back — the PAN upload helper was deleted',
);

const MILKMEN = 'server/milkmanRoutes.ts';
absent(MILKMEN, 'pan-image', 'a PAN photo route is serving again');
absent(MILKMEN, 'panImageUrl', 'the server is reading or writing PAN photos again');

// The number itself is still required — removing the photo must not have taken
// the field with it, or nobody can be paid.
present(SETUP, "renderInput('panNumber'", 'the PAN number field is gone from signup');
present(SETUP, 'formData.panNumber', 'the PAN number is no longer validated at signup');
present(MILKMEN, 'panNumber', 'the server stopped storing the PAN number');

// The column stays: photos taken before the change still have to be accounted
// for. Dropping it would hide them rather than resolve them.
present('shared/schema.ts', 'panImageUrl', 'the pan_image_url column was dropped');

// ── 2. No cash on delivery ───────────────────────────────────────────────────

const CHECKOUT = 'mobile-app/src/screens/customer/CheckoutScreen.tsx';
absent(CHECKOUT, 'handleCODOrder', 'the checkout screen can place a cash order again');
absent(CHECKOUT, "'cod'", 'the checkout screen offers a cash option again');
absent(CHECKOUT, 'cashOnDelivery', 'the cash-on-delivery choice is back on checkout');
present(CHECKOUT, 'handleRazorpayPayment', 'online payment is missing from checkout');

const DASH = 'mobile-app/src/screens/milkman/MilkmanDashboardScreen.tsx';
absent(DASH, 'codPayments', 'the milkman dashboard lists cash to collect again');
absent(DASH, 'showCODModal', 'the cash verification modal is back');

// Installed copies of the app still offer cash and will until their owners
// update, so the refusal has to hold on the server too. A UI-only removal is
// not a removal.
const PAYMENTS = 'server/paymentRoutes.ts';
const payments = read(PAYMENTS);
checks++;
const handler = payments.slice(payments.indexOf('router.post("/cod/create-order"'));
assert.ok(
    handler.slice(0, handler.indexOf('});')).includes('503'),
    `${PAYMENTS}: /cod/create-order is accepting new cash orders again`,
);

// Settling what was already outstanding must still work.
present(PAYMENTS, '/cod/verify-otp', 'outstanding cash payments can no longer be settled');
present(PAYMENTS, '/cod/pending', 'the milkman can no longer see outstanding cash payments');

// ── 3. Firebase Phone Auth stays off the login path ──────────────────────────

const LOGIN = 'mobile-app/src/screens/LoginScreen.tsx';
absent(LOGIN, 'signInWithPhoneNumber', 'the login screen is requesting billed Firebase SMS again');
absent(LOGIN, '@react-native-firebase/auth', 'the login screen imports Firebase auth again');
absent(LOGIN, 'onAuthStateChanged', 'the Firebase completion path is back on the login screen');

// Nothing else in the app may start a phone verification either. messaging()
// for push and auth() for signOut are fine; it is specifically asking Firebase
// to send an SMS that costs money.
const APP_SRC = 'mobile-app/src';
checks++;
{
    const hits = [];
    const walk = (dir) => {
        for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
            const rel = `${dir}/${e.name}`;
            if (e.isDirectory()) walk(rel);
            else if (/\.tsx?$/.test(e.name) && read(rel).includes('signInWithPhoneNumber')) hits.push(rel);
        }
    };
    walk(APP_SRC);
    assert.equal(hits.length, 0, `Firebase SMS verification is being requested in: ${hits.join(', ')}`);
}

// The replacement has to still be there, or login is simply broken.
const AUTH = 'server/authRoutes.ts';
present(AUTH, '/send-otp', 'the app can no longer request an OTP');
present(AUTH, '/verify-otp', 'the app can no longer verify an OTP');

// Old installs still sign in through Firebase and will until their owners
// update. Removing this route logs those people out for good.
present(AUTH, '/firebase-login', 'copies of the app already installed can no longer sign in');

// With Firebase gone, this limiter is the only thing standing between someone
// hammering the endpoint and a SIM that has used up its day. An IP key alone
// is not enough: Indian mobile traffic shares carrier NAT, and an attacker
// just changes address.
checks++;
assert.ok(
    /keyGenerator:\s*\(req\)\s*=>\s*String\(req\.body\?\.phone/.test(read(AUTH)),
    `${AUTH}: the OTP limiter is no longer keyed by phone — the gateway SIM can be drained`,
);

// The OTP has to reach the queue the gateway phone drains, or no SMS is sent.
present('server/services/otpService.ts', 'insert(smsQueue)', 'OTPs are no longer queued for the SMS gateway');

// Claiming and reading in one statement is what stops the same OTP going out
// twice when a status report is lost. Splitting it back into a select and a
// later update reopens that window, and every duplicate is a real SMS off a
// SIM with a daily cap.
const GATEWAY = 'server/gatewayRoutes.ts';
present(GATEWAY, 'FOR UPDATE SKIP LOCKED', 'the SMS queue no longer claims rows atomically — duplicate sends are possible');
present(GATEWAY, 'attempts = COALESCE(attempts, 0) + 1', 'attempts are not counted, so a failing number retries forever');

// ── 4. No Stripe ─────────────────────────────────────────────────────────────
// Stripe came back once already as an unreachable endpoint nobody noticed, and
// an unreachable endpoint that mints a payment intent for a client-named amount
// is a live hole the day someone sets STRIPE_SECRET_KEY. The whole surface is
// gone — server, web client, schema, dependencies — so this checks the whole
// tree rather than a list of files.
{
    const stripeHits = [];
    const skip = new Set(['node_modules', 'dist', 'build', '.git', 'migrations', '.claude', '.expo', 'android', 'ios']);
    const scan = (dir) => {
        for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
            if (skip.has(e.name)) continue;
            const rel = `${dir}/${e.name}`;
            if (e.isDirectory()) scan(rel);
            // This file names it in order to forbid it.
            else if (rel === 'scripts/check-withdrawn.mjs') continue;
            else if (/\.(tsx?|mjs|json|md)$/.test(e.name) && /stripe/i.test(read(rel))) stripeHits.push(rel);
        }
    };
    for (const top of ['server', 'client', 'shared', 'scripts', 'docs', 'mobile-app/src']) {
        if (existsSync(join(root, top))) scan(top);
    }
    checks++;
    assert.equal(stripeHits.length, 0, `Stripe is back in: ${stripeHits.join(', ')}`);

    // package.json is not under any of those directories, so check it directly.
    const pkg = JSON.parse(read('package.json'));
    const deps = [
        ...Object.keys(pkg.dependencies ?? {}),
        ...Object.keys(pkg.devDependencies ?? {}),
    ].filter((name) => /stripe/i.test(name));
    checks++;
    assert.equal(deps.length, 0, `package.json: ${deps.join(', ')} is back as a dependency`);
}

console.log(`check-withdrawn: ${checks} assertions passed`);
