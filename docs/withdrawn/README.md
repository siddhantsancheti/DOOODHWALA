# Withdrawn features

Code that was taken out of the running app but is meant to come back. Each
patch here is the exact removal, in reverse-applicable form — nothing was
rewritten or summarised, so restoring gives back the code that was actually
running, comments and all.

Withdrawn on **12 December 2026**, from `cd97ab0` (App Store 1.0.1 build 37,
Play Store 1.0.0 build 36).

| Patch | What it takes out | Why |
|---|---|---|
| `pan-photo.patch` | PAN card photo upload, storage and retrieval | We collect the PAN *number*, which is who we pay. An image of a government ID is a liability to hold and one more hurdle at signup. |
| `cash-on-delivery.patch` | Cash on delivery, end to end | Online payment only, for now. |
| `firebase-phone-auth.patch` | Firebase Phone Auth on the login screen | Each verification SMS was billed. Login now uses our own OTP, sent from a phone on a desk via the Android SMS gateway. |

## Putting one back

```bash
git apply -R docs/withdrawn/pan-photo.patch
```

That is the whole restore. Then run the checks — `scripts/check-withdrawn.mjs`
asserts these features stay out, so it **will fail**, which is correct and is
how you know the restore worked. Delete the section it names from that script,
or delete the script if both features come back.

```bash
npm run check          # server typecheck
cd mobile-app && npx tsc --noEmit
```

## What each restore needs beyond the patch

**PAN photo.** Nothing else. The `pan_image_url` column was never dropped, so
photos taken before the withdrawal are still attached to their milkmen and the
restored read route will serve them again.

**Cash on delivery.** The patch restores the app UI, the milkman's
cash-to-collect tile and OTP modal, and the server handler that currently
answers `503`. Two things it does not do:

- The app change needs a new build and an App Store review — days, not minutes.
  The server half can deploy on its own, but a server that accepts cash orders
  while no shipped app offers them does nothing.
- There was a known gap when this was withdrawn: `/cod/verify-otp` had **no
  brute-force limit**, unlike `/auth/verify-otp` which allows five attempts per
  ten minutes. Six digits with unlimited guesses. Fix that before cash goes
  back, not after.

**Firebase phone auth.** The patch touches one file, the login screen, and
puts back `signInWithPhoneNumber`, the `onAuthStateChanged` completion path and
the uid guard that stopped it exchanging a token twice. Everything it depends on
is still in the tree and was deliberately left there:

- `useAuth().firebaseLogin` and `POST /api/auth/firebase-login` were never
  removed. Copies of the app installed before this change still sign in through
  them, and they keep working.
- `@react-native-firebase/auth` is still a dependency, still imported by
  `useAuth` so that logging out also clears any Firebase session left behind by
  an older build.

So restoring is the one file, a build and a store review. Firebase billing
restarts the moment a restored build starts requesting verifications again.

Worth knowing before you reach for this: the reason to come back is a carrier
problem, not a code problem. A consumer SIM is cut off after a few hundred
messages a day, and commercial SMS in India is supposed to be sent through a
DLT-registered sender. If the gateway SIM gets blocked, this patch is the way
back to a login screen that works while that is sorted out.

## The caveat that matters

A patch is a diff against the code as it stood on 12 December 2026. The further
the surrounding files drift, the more likely `git apply` refuses. If that
happens, `git apply -3` will try a three-way merge, and failing that the
original code is still in the history:

```bash
git log --oneline -- mobile-app/src/lib/panUpload.ts
git show <commit>^:mobile-app/src/lib/panUpload.ts
```

**Git history is what actually keeps this safe.** These patches are a
convenience so you can see what was removed and put it back in one command,
without knowing which commit to look in. They are not the backup.
