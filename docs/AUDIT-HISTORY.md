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
