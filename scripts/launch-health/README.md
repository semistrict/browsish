# Pilot health rehearsal

Run `node --test scripts/launch-health/report.test.mjs` from the repository root.
For a synthetic JSON array matching `fixture()` in the test, run
`node scripts/launch-health/report.mjs < fixture.json`. Exit 0 means all supplied
groups passed, 1 means hold or stop, 2 means invalid input. No network, collection,
notification or release integration. A pass cannot authorize expansion.

## Signal inventory

* In deploy/cloudflare/src/index.ts, Cold boot ready logs VM, attach, launch
  and health probes. The runtimeNote helper distinguishes cladefs and image.
  Count one fallback per boot using the full image when optimized boot was
  intended, including an unavailable import or a retry. Exclude deliberate
  full-image runs. The image label alone cannot establish intent.
* The runtime importer stores job state. scripts/ship.sh warns and returns on
  failed import or readiness timeout. Supply the worst runtime state observed
  each day from synthetic importer results, independently of shell exit.
* recordVolumeCheckpoint follows sync. Periodic live snapshot failures warn
  in the alarm handler. Count failed save operations once after retries.
  Verify committed loss separately by reopening a synthetic profile.
* client/src/main.ts tracks connected/reconnecting and viewer pauses.
  client/src/renderer/video_passthrough.ts schedules presentation. Neither
  transport connection nor container readiness proves usable input. No
  joined Open-to-input measure was found in these paths.

## Fixture contract and proposed D7 pilot gates

Supply one group for every expected release (v-number or short/full SHA),
runner (cloudflare, hotbed, firecracker) and client (web, macos, mobile).
Include empty groups for missing combinations. The tool cannot detect omitted
groups. Use the same seven consecutive completed UTC dates for all groups.
Use synthetic counters only. Never feed raw logs, identifiers, page data,
URLs, credentials or error text.

Cold (new runtime) and warm (existing runtime) histograms contain
[milliseconds, count] pairs measured from Open until both presentation and
a synthetic input acknowledgement. Include each attempt once, using null
milliseconds for blank, failed or timed-out attempts. Nearest-rank p95
places these last. Count unexpected transport losses once per outage,
excluding forced drills, background suspension, sleep, takeover and close.
Forced reconnect drills count as restored only if the same tab accepts
input within 10 seconds after network return. Timeouts remain in denominators.

Operations holds invitations on incomplete coverage, fewer than 100 starts
or 30 forced reconnects per group, startup within 30 seconds below 99%,
cold/warm p95 above 10/3 seconds or restoration below 99%. Require both
temperature samples. The brief gives no separate minimum per temperature.
As conservative rehearsal defaults, hold at the first unexpected loss,
save failure, fallback or failed/unverified Cloudflare import. These extra
holds and pilot gates await approval. A single committed loss or permission
error stops the pilot immediately. Finance and admission checks remain separate.

| Alert | Response owner | First diagnostic step |
| --- | --- | --- |
| Coverage | Operations | Check expected groups, dates and attempt counts. |
| Startup or latency | Viewer lead | Split the fixture at Worker readiness, presentation and input acknowledgement. |
| Disconnect or reconnect | Transport lead | Check pause reason and same-tab acknowledgement against network return. |
| Save failure or loss | Storage lead | Compare last acknowledged checkpoint with synthetic reopen result. |
| Import or fallback | Runtime lead | Check importer state for the release before comparing boot image selection. |
| Permission error | Access control lead | Replay the synthetic role matrix against expected grants. |

Operations coordinates holds. Release owner approves restart after incident
review, correction and verified retest.
