// Precompiled Tailwind (2026-12-31): replaces the in-browser Play CDN
// (cdn.tailwindcss.com), which compiled CSS on every page load and again on
// every DOM change — the flash of unstyled content and table-redraw jank.
// Same v3 defaults as the CDN, no theme changes. Rebuild after adding classes:
//   npm run build:css      (the test suite fails if public/tw.css is stale)
module.exports = {
  content: ['./public/**/*.html', './public/**/*.js'],
  // Class names built at runtime that the scanner can't see as literals.
  safelist: [
    { pattern: /^grid-cols-[1-5]$/, variants: ['xl'] },   // period-cards.js: xl:grid-cols-${n}
  ],
  theme: { extend: {} },
  plugins: [],
};
