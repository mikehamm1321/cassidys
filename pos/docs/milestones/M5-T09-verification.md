# M5-T09a operational driver app verification

2026-11-08; software only, local reachable hub. Cash collection T09b is H-PAY.

The mobile app pairs a device, signs in with a staff PIN and shows only that driver's
active run. Stops retain dispatcher order. Driver can open an explicit address link,
confirm delivery, then return after all stops are delivered. Hub prices/payment
labels remain unchanged; no bank/settlement or card/cash mutation is available.

Red-first component/auth tests and scoped checks pass: driver18, live guards5,
typecheck and lint. Tests cover durable exact retry, corrupt/storage-full handling,
staff/device separation, stale confirmation, idle/denial, late reads/acknowledgements,
contact cleanup on return and credential containment. Dependencies reuse installed
KDS React/Vite/UI/realtime versions; frozen offline install passed without downloads.

Independent read-only review found two storage-failure privacy paths: return cleanup
could leave contacts visible, and token deletion could prevent locking. Three red
regressions reproduced them; fixes purge in-memory state first and signal denial
regardless of storage cleanup. Reviewer approved the fixes. No assertions weakened.

Live Edge/hub run passed at2026-11-08T14:43:15.279Z with390×844 mobile viewport.
The existing dispatch runner created a real synthetic two-stop run. Driver delivery
committed while its response was dropped. Locking and signing in as the other driver
exposed neither contacts nor the pending request. Original driver restored/reloaded
and retried the same key/body; one version advanced. Second stop and return completed,
then contacts disappeared. Prices, UNPAID and2005-cent declared bank were unchanged.
No horizontal overflow,56px navigation/confirmation targets, no browser errors.
All four mobile screenshots inspected, including confirmation and recovery states.

Fixture cleanup returned runs, closed shifts and cancelled the unused order through
events. Synthetic history retained; existing shop configuration untouched. No printer,
cash, geocoding, real customer/import or external map request occurred. The navigation
href was inspected only. Normal hub location is restored after this check.

Full ship gate is required before commit; PROGRESS records the final hash/result.
Evidence: logs/driver-mobile-browser-report.json; reusable runner and setup are in
tests/e2e/README.md. Actual road connectivity needs the future secure cloud transport
(ADR-0008), and physical phone/off-site validation is not claimed. Q-35 failed-delivery
exceptions and Q-18 financial settlement remain owner decisions.
