/**
 * Real-browser long-content check (opt-in; jsdom cannot lay anything out).
 *
 *   npm i --no-save puppeteer-core@26.3.0   (version this audit was last run with; not a project dependency)
 *   npx vite build --config web/vite.config.ts --outDir <dir> --emptyOutDir
 *   SITE_DIR=<dir> node web/test/browser/long-content.mjs
 *
 * The browser is found automatically (Chrome or Edge in their usual places) or given as CHROME=<path>. It
 * always runs with a throwaway profile in the system temp folder, deleted afterwards: nothing is read from
 * or written to a personal browser profile, and nothing needs to be checked in.
 *
 * Serves the built app with a stand-in API whose names and addresses are one long unbroken word, opens
 * checkout, order details, order history and the confirmation dialogs at 390, 820 and 1440 px, and measures
 * overflow per element: boxes leaving the viewport, content clipped by an `overflow: hidden` box, and
 * content spilling out of its box. Only an explicit allowlist of scroll containers (the cuisine chips) and the decorative featured plate are
 * excused; any other scrolling box is a finding. Negative controls (protections off, an accidental scroller, removed content) must all be
 * detected. Exits non-zero on any unintended finding, a page that did not render its content, or a
 * detector that failed its own positive control.
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import puppeteer from "puppeteer-core";

const SITE = path.resolve(process.env.SITE_DIR ?? "public");
const LONG = "SriVenkateshwaraTiffinAndMealsCornerForAuthenticTraditionalSouthIndianBreakfast".repeat(2); // unbroken, 150 chars
const LONGADDR = "Flat4B-" + "ExtremelyLongUnbrokenStreetNameWithoutAnySpaces".repeat(3) + ",Bengaluru";
const O1 = "00000000-0000-4000-9000-000000000001", O2 = "00000000-0000-4000-9000-000000000002", O3 = "00000000-0000-4000-9000-000000000003"; // order ids are UUIDs, as the backend makes them
const at = new Date().toISOString();
const items = [{ dishId: "D1", name: LONG, quantity: 100, unitPrice: 999999, lineTotal: 99999900 }, { dishId: "D2", name: "Dosa " + LONG.slice(0, 60), quantity: 4, unitPrice: 10, lineTotal: 40 }];
const order = (id, status = "PREPARING") => ({ orderId: id, restaurant: { id: "R1", name: LONG }, status, items, total: 99999940, etaMinutes: 40, address: LONGADDR, placedAt: at, timeline: [{ status: "PLACED", at }, { status: "ACCEPTED", at }, { status: "PREPARING", at }] });
const J = (res, code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(body === undefined ? "" : JSON.stringify(body)); };
const DISH = { id: "D1", name: LONG, price: 100, vegType: "veg", jainFriendly: true, spiceLevel: 1, allergens: [], prepMinutes: 10, rating: 4.5 };
let mode = {};
const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname.startsWith("/api/")) {
    const p = url.pathname.slice(4);
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (p === "/auth/me") return J(res, 200, { user: { email: "asha@example.com", createdAt: at } });
      if (p === "/profile") return J(res, 200, { profile: { fullName: "Asha", address: LONGADDR, city: "Bengaluru", diet: "veg", allergens: [], defaultBudget: 500 } });
      if (p === "/cart") return J(res, 200, { cart: { restaurant: { id: "R1", name: LONG, isOpen: true }, items, total: 99999940, etaMinutes: 40, budget: null, effectiveRestrictions: { diet: null, allergens: [], maxTotal: null }, restrictions: { diets: [], allergens: [], maxTotal: null }, warnings: [] } });
      if (p === "/orders/preview") return J(res, 200, { confirmationId: "c1", restaurant: { id: "R1", name: LONG }, items, total: 99999940, etaMinutes: 40, address: LONGADDR, expiresAt: new Date(Date.now() + 6e5).toISOString(), requiresExtraConfirmation: true, effectiveRestrictions: { diet: null, allergens: ["peanut_" + "x".repeat(25)], maxTotal: null } });
      if (p === "/orders" && req.method === "POST") return mode.hang ? undefined : J(res, 500, {});
      if (p === "/orders") return J(res, 200, { orders: [order(O1), order(O2, "DELIVERED"), order(O3, "CANCELLED")] });
      if (p.endsWith("/cancel")) { return J(res, 500, {}); }
      if (p.startsWith("/orders/")) return J(res, 200, { order: order(({ [O1]: O1, [O2]: O2, [O3]: O3 })[p.split("/")[2]] ?? O1) });
      if (p.startsWith("/public/restaurants") && p.endsWith("/menu")) return J(res, 200, { restaurant: { id: "R1", name: LONG, city: "Bengaluru", cuisine: "South Indian", rating: 4.4, isOpen: true, openHours: null, priceBand: 2 }, total: 1, nextOffset: null, dishes: [{ id: "D1", name: LONG, price: 100, vegType: "veg", jainFriendly: true, spiceLevel: 1, allergens: [], prepMinutes: 10, rating: 4.5 }] });
      if (p.startsWith("/public/")) return J(res, 200, { city: "Bengaluru", total: 1, nextOffset: null, restaurants: [{ id: "R1", name: LONG, city: "Bengaluru", cuisine: "South Indian", rating: 4.4, isOpen: true, openHours: null, priceBand: 2, matchingDishCount: 1, dishes: [DISH] }] });
      J(res, 404, { error: "NOT_FOUND" });
    });
    return;
  }
  let f = path.join(SITE, url.pathname === "/" ? "index.html" : url.pathname);
  if (!f.startsWith(SITE) || !fs.existsSync(f)) f = path.join(SITE, "index.html");
  const ext = path.extname(f);
  res.writeHead(200, { "content-type": { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".jpg": "image/jpeg" }[ext] ?? "application/octet-stream" });
  fs.createReadStream(f).pipe(res);
}).listen(Number(process.env.PORT ?? 4789));

const CANDIDATES = [
  process.env.CHROME,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].filter(Boolean);
const executablePath = CANDIDATES.find((c) => fs.existsSync(c));
if (!executablePath) throw new Error("No Chrome or Edge found; set CHROME=<path to the executable>.");
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "twiggy-audit-"));
const browser = await puppeteer.launch({ executablePath, headless: true, userDataDir: profile, args: ["--no-sandbox", "--no-first-run", "--disable-extensions", "--disable-sync"] });
console.log("browser:", await browser.version(), "| profile:", profile);
const cleanup = async () => {
  await browser.close().catch(() => {});
  fs.rmSync(profile, { recursive: true, force: true });
};

// Reports every element whose box leaves the viewport, or whose content overflows a box that clips it.
// The only boxes that may scroll sideways, by design. Anything else that scrolls is an accidental scroll container.
const ALLOWED_SCROLL = ["div.toolbar", "div.chips"];
const audit = (allowed) => {
  const vw = document.documentElement.clientWidth;
  const out = [];
  const label = (el) => (el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") + (typeof el.className === "string" && el.className ? "." + el.className.trim().split(/\s+/).join(".") : "")).slice(0, 80);
  // Only an allowlisted scroll container excuses what is inside it; any other scroller is reported below.
  const scroller = (el) => { for (let n = el; n && n !== document.body; n = n.parentElement) { const o = getComputedStyle(n).overflowX; if ((o === "auto" || o === "scroll") && n.scrollWidth > n.clientWidth + 1 && allowed.includes(label(n))) return n; } return null; };
  for (const el of document.querySelectorAll("body *")) {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || el.closest("[hidden]") || el.closest(".visually-hidden") || el.classList.contains("visually-hidden") || el.classList.contains("skip")) continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    // The featured plate is drawn larger than its column on purpose and runs off the edge (see .stage in components.css); it holds no text.
    // `section.featured` clips it, so its own clipping is expected, while every text box inside it is still audited on its own.
    if (el.closest(".stage")) { if (el.textContent.trim() === "") { out.push({ kind: "decorative(intentional)", el: label(el) }); continue; } }
    if (el.matches("section.featured") && ["hidden", "clip"].includes(cs.overflowX) && ![...el.querySelectorAll("*")].some((c) => !c.closest(".stage") && c.getBoundingClientRect().right > el.getBoundingClientRect().right + 1)) { out.push({ kind: "decorative(intentional)", el: label(el) }); continue; }
    const sc = scroller(el);
    const intentional = sc ? label(sc) : null;
    if ((r.right > vw + 1 || r.left < -1) && !intentional) out.push({ kind: "outside-viewport", el: label(el), left: Math.round(r.left), right: Math.round(r.right), vw });
    const clips = ["hidden", "clip"].includes(cs.overflowX);
    if (el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0 && cs.display !== "inline") {
      if (clips) out.push({ kind: "content-clipped", el: label(el), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, text: (el.textContent || "").trim().slice(0, 30) });
      else if (!["auto", "scroll"].includes(cs.overflowX)) out.push({ kind: "content-overflows-box", el: label(el), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, text: (el.textContent || "").trim().slice(0, 30) });
      else out.push(allowed.includes(label(el)) ? { kind: "scroll-container(intentional)", el: label(el), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth } : { kind: "accidental-scroll-container", el: label(el), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth });
    }
    if (cs.textOverflow === "ellipsis" && el.scrollWidth > el.clientWidth + 1) out.push({ kind: "ellipsis-truncated", el: label(el), text: (el.textContent || "").trim().slice(0, 30) });
  }
  const d = document.documentElement;
  return { docScrollWidth: d.scrollWidth, vw, bodyScrollWidth: document.body.scrollWidth, findings: out };
};

const pages = [
  ["home", "#/"],
  ["menu", "#/restaurants/R1"],
  ["cart", "#/cart"],
  ["checkout", "#/checkout"],
  ["checkout+dialog", "#/checkout", async (p) => { await p.click('input[type=checkbox]'); await p.evaluate(() => [...document.querySelectorAll("button")].find((b) => /^Place order/.test(b.textContent))?.click()); await p.waitForSelector('[role=alertdialog]'); }],
  ["checkout-unknown", "#/checkout", async (p) => { await p.click('input[type=checkbox]'); await p.evaluate(() => [...document.querySelectorAll("button")].find((b) => /^Place order/.test(b.textContent))?.click()); await p.waitForSelector('[role=alertdialog]'); await p.evaluate(() => [...document.querySelectorAll('[role=alertdialog] button')].find((b) => /Yes, place/.test(b.textContent))?.click()); await p.waitForFunction(() => document.body.textContent.includes("couldn’t confirm whether your order was placed") || document.body.textContent.includes("Something went wrong")); }],
  ["orders", "#/orders"],
  ["order", "#/orders/" + O1 + ""],
  ["order+dialog", "#/orders/" + O1 + "", async (p) => { await p.evaluate(() => [...document.querySelectorAll("button")].find((b) => b.textContent === "Cancel order")?.click()); await p.waitForSelector('[role=alertdialog]'); }],
  ["order-uncertain", "#/orders/" + O1 + "", async (p) => { await p.evaluate(() => [...document.querySelectorAll("button")].find((b) => b.textContent === "Cancel order")?.click()); await p.waitForSelector('[role=alertdialog]'); await p.evaluate(() => [...document.querySelectorAll('[role=alertdialog] button')].find((b) => b.textContent === "Cancel order")?.click()); await p.waitForFunction(() => document.body.textContent.includes("couldn’t confirm whether your order was cancelled")); }],
];
const filter = process.env.SHOTS;
const expectText = { cart: "SriVenkateshwara", checkout: "SriVenkateshwara", "checkout+dialog": "high-value", "checkout-unknown": "couldn’t confirm whether your order was placed", orders: "SriVenkateshwara", order: "ExtremelyLong", "order+dialog": "Cancel this order", "order-uncertain": "couldn’t confirm whether your order was cancelled", menu: "SriVenkateshwara", home: "SriVenkateshwara" };
const results = {};
for (const w of [390, 820, 1440]) {
  for (const [name, hash, act] of pages) {
    const page = await browser.newPage();
    await page.setViewport({ width: w, height: 900 });
    await page.goto("http://127.0.0.1:" + (process.env.PORT ?? 4789) + "/" + hash, { waitUntil: "load" });
    await page.waitForFunction((t) => document.body.textContent.includes(t) || document.body.textContent.includes("couldn’t"), { timeout: 8000 }, "SriVenkateshwara").catch(() => {});
    let acted = true;
    try { if (act) await act(page); } catch (e) { acted = false; console.log("ACT FAIL", name, w, e.message); }
    await new Promise((r) => setTimeout(r, 300));
    const a = await page.evaluate(audit, ALLOWED_SCROLL);
    const want = expectText[name];
    a.acted = acted; // the dialog or state this page exists to show was actually reached
    a.dialog = await page.evaluate(() => !!document.querySelector("[role=alertdialog]"));
    a.rendered = await page.evaluate((t) => document.body.textContent.includes(t), want);
    a.errorState = await page.evaluate(() => /couldn’t load|couldn’t be placed|can’t be placed yet|Something went wrong/.test(document.body.textContent));
    results[`${w} ${name}`] = a;
    if (filter) await page.screenshot({ path: `shot-${w}-${name.replace(/\W/g, "_")}.png` });
    await page.close();
  }
}

// Positive control: the detector must flag a deliberately overflowing element, or "clean" means nothing.
const probe = await browser.newPage();
await probe.setViewport({ width: 390, height: 900 });
await probe.setContent('<div style="width:200px;overflow:hidden"><span style="display:inline-block;width:500px">x</span></div><div id="wide" style="width:600px">wide</div>');
const control = await probe.evaluate(audit, ALLOWED_SCROLL);
await probe.close();
const controlOk = control.findings.some((f) => f.kind === "outside-viewport") && control.findings.some((f) => f.kind === "content-clipped");

// The only two overhangs that are deliberate, each excused by element AND kind AND size: the cart count (99+) overhangs its
// button, and the chip strip bleeds 5px so focus rings are not clipped. Matching on the element alone would also excuse an
// accidental scroller or clipped text on those same elements, so anything else on them is still a finding.
const EXCUSED_OVERHANG = [
  { el: "a.icon-button.cart-link", kind: "content-overflows-box", maxOverhang: 8 },
  { el: "div.toolbar", kind: "content-overflows-box", maxOverhang: 8 },
];
const unintended = (f) => {
  if (f.kind.includes("intentional")) return false;
  return !EXCUSED_OVERHANG.some((e) => e.el === f.el && e.kind === f.kind && typeof f.scrollWidth === "number" && f.scrollWidth - f.clientWidth <= e.maxOverhang);
};
let failed = !controlOk;
if (!controlOk) console.log("POSITIVE CONTROL FAILED: the audit did not detect a known overflow");
for (const [k, v] of Object.entries(results)) {
  const bad = v.findings.filter(unintended);
  const docOverflow = v.docScrollWidth > v.vw;
  const missing = !v.rendered; // every page must show its actual content
  const name = k.slice(k.indexOf(" ") + 1);
  const noDialog = /dialog$/.test(name) && !v.dialog; // a dialog page that did not open a dialog proves nothing
  if (bad.length || docOverflow || missing || !v.acted || noDialog || v.errorState) failed = true;
  if (!v.acted || noDialog || v.errorState) console.log("   ^ NOT REACHED:", !v.acted ? "interaction failed" : noDialog ? "no dialog opened" : "error state shown");
  console.log(k.padEnd(24), missing ? "NOT-RENDERED" : "rendered", `doc=${v.docScrollWidth}/${v.vw}`, bad.length ? "FINDINGS " + JSON.stringify(bad) : "clean", v.findings.filter((f) => f.kind.includes("intentional")).map((f) => f.el).join(","));
}

// Negative control on the real app: with the app's own overflow protections switched off, the same audit must
// report genuine clipping or overflow on the long-content pages. If it stays clean, a clean result above means nothing.
const broken = await browser.newPage();
await broken.setViewport({ width: 390, height: 900 });
await broken.goto("http://127.0.0.1:" + (process.env.PORT ?? 4789) + "/#/orders/" + O1 + "", { waitUntil: "load" });
await broken.waitForFunction(() => document.body.textContent.includes("ExtremelyLong"), { timeout: 8000 });
await broken.addStyleTag({ content: "*{overflow-wrap:normal!important;word-break:normal!important;min-width:auto!important;}" });
await new Promise((r) => setTimeout(r, 200));
const sabotaged = await broken.evaluate(audit, ALLOWED_SCROLL);
await broken.close();
const caught = sabotaged.findings.filter(unintended).length > 0 || sabotaged.docScrollWidth > sabotaged.vw;
console.log("negative control (protections off):", caught ? `detected ${sabotaged.findings.filter(unintended).length} finding(s), doc=${sabotaged.docScrollWidth}/${sabotaged.vw}` : "NOT DETECTED");
if (!caught) failed = true;

// Negative control: an accidental scroll container (not on the allowlist) must be reported, not excused.
const trap = await browser.newPage();
await trap.setViewport({ width: 390, height: 900 });
await trap.setContent('<div class="panel" style="width:200px;overflow-x:auto"><span style="display:inline-block;width:500px">x</span></div>');
const trapped = await trap.evaluate(audit, ALLOWED_SCROLL);
await trap.close();
const trapCaught = trapped.findings.some((f) => f.kind === "accidental-scroll-container");
console.log("negative control (accidental scroller):", trapCaught ? "detected" : "NOT DETECTED");
if (!trapCaught) failed = true;

// Negative control (reproduces the F6-FIX-4 audit finding): a 300px accidental horizontal scroller inside a 100px cart link
// is detected by `audit` and must survive the final filter at every width, not be excused because of the element's name.
let cartLinkOk = true;
for (const w of [390, 820, 1440]) {
  const t = await browser.newPage();
  await t.setViewport({ width: w, height: 900 });
  await t.setContent('<a class="icon-button cart-link" href="#" style="display:block;width:100px;overflow-x:auto"><span style="display:inline-block;width:300px">cart</span></a>' +
    '<a class="icon-button cart-link" href="#" style="display:block;width:100px;overflow:hidden"><span style="display:inline-block;width:300px">clipped</span></a>' +
    '<div class="toolbar" style="width:100px;overflow:hidden"><span style="display:inline-block;width:300px">x</span></div>');
  const r = await t.evaluate(audit, ALLOWED_SCROLL);
  await t.close();
  const kept = r.findings.filter(unintended);
  const ok = kept.some((f) => f.el === "a.icon-button.cart-link" && f.kind === "accidental-scroll-container") && kept.some((f) => f.el === "a.icon-button.cart-link" && f.kind === "content-clipped") && kept.some((f) => f.el === "div.toolbar" && f.kind === "content-clipped");
  if (!ok) cartLinkOk = false;
  console.log(`negative control (cart-link scroller, ${w}px):`, ok ? "detected" : "NOT DETECTED " + JSON.stringify(r.findings));
}
if (!cartLinkOk) failed = true;
// ...while the genuine 5px overhang stays excused, so the exemption is narrow rather than gone.
{
  const t = await browser.newPage();
  await t.setViewport({ width: 390, height: 900 });
  await t.setContent('<a class="icon-button cart-link" href="#" style="display:block;width:42px"><span style="display:inline-block;width:47px">99+</span></a>');
  const r = await t.evaluate(audit, ALLOWED_SCROLL);
  await t.close();
  const kept = r.findings.filter(unintended);
  const fine = r.findings.some((f) => f.el === "a.icon-button.cart-link") && kept.length === 0;
  console.log("control (intentional 5px cart-badge overhang stays excused):", fine ? "ok" : "WRONG " + JSON.stringify(r.findings));
  if (!fine) failed = true;
}

// Negative control: a real page that is missing its content must be reported as not rendered.
const blank = await browser.newPage();
await blank.setViewport({ width: 390, height: 900 });
await blank.goto("http://127.0.0.1:" + (process.env.PORT ?? 4789) + "/#/orders/" + O1, { waitUntil: "load" });
await blank.waitForFunction(() => document.body.textContent.includes("ExtremelyLong"), { timeout: 8000 });
await blank.evaluate(() => { document.querySelector("#root, body > div")?.replaceChildren(); });
const blankRendered = await blank.evaluate((t) => document.body.textContent.includes(t), expectText.order);
await blank.close();
console.log("negative control (content removed):", blankRendered ? "NOT DETECTED" : "detected");
if (blankRendered) failed = true;

// Positive evidence of what was verified, so a pass cannot be an empty one.
const pagesChecked = Object.keys(results).length;
console.log("pages audited:", pagesChecked, "(", pages.length, "pages x 3 widths )");
if (pagesChecked !== pages.length * 3) failed = true;

await cleanup();
server.close();
console.log(failed ? "FAIL" : "PASS");
process.exit(failed ? 1 : 0);
