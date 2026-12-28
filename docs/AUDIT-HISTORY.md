# Weekly audit history

One row block per Sunday audit, appended by the audit (docs/WEEKLY-AUDIT.md).
Next week's speed table compares against the latest block here.

## 2026-12-07 (Sun Dec 6 PST)

Speed (prod, gzip, seconds):

| Probe | Cold | Warm |
|---|---|---|
| /api/brands?preset=last30d | 0.45 | 0.46 |
| /api/preset-metrics | 0.70 | 0.53 |
| /api/metrics last month (Nov) | 6.11 | 0.19 |
| /api/metrics 1 year | 81.3 | 0.37 |
| brand page → period cards with money | 5.6 | |
| dashboard → non-zero cards | 2.9 | |
| PPC page (networkidle) | 8.7 | |
| brand report page (networkidle) | 22.3 | |
| PDF export, real UI click → download | 2.8 | |

Accuracy: last7d + MTD for zellies / kidstar / acure = Sellerboard exactly
(units, sales, net profit, every marketplace). Presets yesterday/MTD/last
month = sellerboard_daily per marketplace.

Preset rows: 0.67–0.81 MB each, all rebuilt after lastSync.

Amazon-side units vs Sellerboard (before repair): Nov 28 CA 269/400,
Nov 30 US 15/21, Dec 2 CA 37/143, Dec 3 0/187, Dec 4 US 2/22, Dec 5 CA
24/190. Root cause: shrink-guard array aliasing (every complete day write
since Nov 30 wrote nothing), fixed in f7226b8. After re-pulls (05:43 UTC):
Nov 28 400/400 · Nov 30 452/453 · Dec 2 143/143 · Dec 3 185/187 · Dec 4
177/177 · Dec 5 188/190 CA; US exact on all six.

## 2026-12-14 (Sun Dec 13 PST)

Speed (prod, gzip, seconds; cold = right after a traffic repair cleared the range cache):

| Probe | Cold | Warm |
|---|---|---|
| /api/brands?preset=last30d | 2.58 | 0.71 |
| /api/preset-metrics | 0.74 | 0.67 |
| /api/metrics last month (Nov) | 8.49 | 0.25 |
| /api/metrics 1 year | 134.3 (2nd sample 111.2) | 0.41 |
| brand page → period cards with money | 7.5 | |
| dashboard → non-zero cards | 1.2 | |
| PPC page (networkidle) | 9.4 | |
| brand report page (networkidle) | 41.5 (re-run 5.6 / 2.7) | |
| PDF export, real UI click → download | 3.1 | |

Accuracy: last7d + MTD kidstar / acure / trimax / supreme = Sellerboard
exactly (units, sales, net, every marketplace). Zellies CA +2u / +C$130.02 =
the newly mapped bundle B0HQGG9XYH (SB rows re-tag on the next ingest).
Amazon units vs Sellerboard Dec 4-12: CA/US within 1 unit every day.

Sessions incident: S&T requests covered D and D+1 (Amazon reads the date
portion of dataStartTime/dataEndTime); the day-2..4 traffic re-pull wrote
~2x sessions/page views since Nov 20 (CA 1.7-2.5x, US 2.7-6.9x, UK Nov 19 +
Nov 25 on). Fixed in c5e8434 (stDataRange). Re-pulled Nov 19 - Dec 12: every
day now 0.95-1.00 of Sellerboard on the ASINs SB lists (Nov 30 onward exact);
remaining US gaps are ASINs SB lists with 0 sessions.

Preset rows: 0.64-0.79 MB each, all rebuilt after lastSync.

## 2026-12-21 (Sun Dec 20 PST)

Speed (prod, gzip, seconds; cold = right after a Sellerboard ingest cleared the range cache):

| Probe | Cold | Warm |
|---|---|---|
| /api/brands?preset=last30d | 0.90 | 0.88 |
| /api/preset-metrics | 0.47 | 0.79 |
| /api/metrics last month (Nov) | 6.97 | 0.18 |
| /api/metrics 1 year | 191.1 under audit load; 102.4 quiet | 0.36 |
| brand page → period cards with money | 8.1 | |
| dashboard → non-zero cards | 1.8 | |
| PPC page (networkidle) | 10.3 | |
| brand report page (networkidle) | 17.6 | |
| PDF export, real UI click → download | 4.3 | |

Accuracy: last7d + MTD zellies / kidstar / acure / trimax / supreme =
Sellerboard exactly (units, sales, net, every marketplace) except Zellies CA
MTD net -$2.83 = two bundles mapped this audit (SB rows re-tag on next ingest).
Amazon units = Sellerboard exactly Dec 11-19 CA/US. Sessions = Sellerboard
exactly on every SB-listed ASIN Dec 11-18 (S&T range fix holding).
Sellerboard RMC feed delivered Dec 19 late (missing at the 12:45 UTC ingest,
present at 02:50 UTC). WMCA feed configured but always "not ready" (0 rows).

UK ads: daily since connect, app = Sellerboard / 1.20 (UK VAT) every day.

Brands blob 3.54 MB; one save hit a statement timeout → retry added.
Preset rows 0.61-0.79 MB, all rebuilt after lastSync.

## 2026-12-28 (Sun Dec 27 PST)

Speed (prod, gzip, seconds) — before → after 99e379b (date-windowed range scans):

| Probe | Cold before | Cold after | Warm after |
|---|---|---|---|
| /api/brands?preset=last30d | 2.53 | 2.90 | 0.78 |
| /api/preset-metrics | 0.64 | 0.52 | 0.56 |
| /api/metrics last month (Nov) | 13.52 | 7.44 | 0.20 |
| /api/metrics 1 year | 175-184 (warm repeat 104: degraded, uncached) | 115-143 | 0.78 |
| brand page → period cards with money | 15.4 | 8.6 | |
| dashboard → non-zero cards | 1.3 | 1.3 | |
| PPC page (networkidle) | 9.8 | 10.8 | |
| brand report page (networkidle) | 15.3 | 14.1 | |
| PDF export, real UI click → download | 5.4 | 2.8 | |

Root cause: sellerboard_daily page at offset 50,000 took 6.9 s (1.1 s on
2026-12-14); ten in parallel hit the statement timeout → degraded build.
After the fix the 1-year payload is identical on all 829 fingerprinted
numbers (before vs after).

Accuracy: last7d + MTD zellies / kidstar / acure / trimax / supreme =
Sellerboard exactly. Amazon units = SB exactly Dec 18-26 CA/US. Sessions = SB
exactly Dec 17-25 CA/US/UK. Presets yesterday / MTD / last month = SB to the
cent per marketplace. UK ad spend near zero since Dec 22 (app and SB agree).
