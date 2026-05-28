/** @type {import('tailwindcss').Config} */
// We compile Tailwind ahead of time into public/tailwind.css. The CDN
// approach (https://cdn.tailwindcss.com) doesn't survive in Electron's
// default CSP, and even when it does it requires an internet connection
// at first launch. Bundling the styles solves both problems.
//
// Keep `content` aligned with where we actually use Tailwind classes —
// changing class names in those files without regenerating the CSS will
// silently leave styles missing. `npm run build:css` regenerates.
module.exports = {
  content: ["./public/**/*.{html,js}"],
  theme: { extend: {} },
  plugins: [],
}
