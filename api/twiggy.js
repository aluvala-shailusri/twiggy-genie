// The Vercel Function. The application is compiled by `npm run build` (tsc) into dist/, and this file only hands each
// request to it, so that Vercel packages exactly what ran in the tests. See src/vercel.ts.
export { default } from "../dist/src/vercel.js";
