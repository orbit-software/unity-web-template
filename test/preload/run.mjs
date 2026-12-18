// One download per engine file: renders dist/PortalSDK/index.html with fake build files, serves it
// from a local HTTP server, opens it in headless Chromium and WebKit and checks that
//   1. every boot file (loader, framework, data, wasm) reaches the server exactly once,
//   2. the loader itself still requests each of them (the hinted response is what it gets),
//   3. each hinted download starts before the SDK script has finished downloading, and a file
//      the template does not hint in that browser is requested only by the loader, as before,
//   4. the loader starts only after PortalSDK.initialize() (window.runGame), as before.
//
// Usage: npm install && npx playwright install chromium webkit && npm test
//   node run.mjs [--template <index.html>] [--loader <real Build/*.loader.js>] [--cache no-store|max-age]
//                [--browser chromium|webkit|firefox] [--sdk-delay ms] [--init-delay ms] [--visits n] [--report-only]
// --loader runs a real Unity loader instead of fixtures/loader-stub.js (which copies the request
// code of the Unity 2022.3 loader). Without --cache both cache modes run: no-store proves the
// hint itself is reused, max-age is what the game hosts send (browser_ttl one day).

import { chromium, firefox, webkit } from "playwright";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { randomBytes } from "node:crypto";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = parseArgs(process.argv.slice(2));
const templatePath = args.template ?? path.join(here, "../../dist/PortalSDK/index.html");
const loaderSource = readFileSync(args.loader ?? path.join(here, "fixtures/loader-stub.js"));
const sdkDelay = Number(args["sdk-delay"] ?? 1500);
const initDelay = Number(args["init-delay"] ?? 6000);
const cacheModes = args.cache ? [args.cache] : ["no-store", "max-age"];
const browsers = args.browser ? [args.browser] : ["chromium", "webkit"];
const reportOnly = Boolean(args["report-only"]);
const EXPECTED_SDK = "https://sdk.portalapp.games/sdk.umd.js";

const build = {
  "Build/game.loader.js": { body: loaderSource, type: "text/javascript" },
  "Build/game.framework.js": { body: readFileSync(path.join(here, "fixtures/framework.js")), type: "text/javascript" },
  "Build/game.data": { body: randomBytes(1 << 20), type: "application/octet-stream" },
  "Build/game.wasm": { body: paddedWasm(1 << 20), type: "application/wasm" },
};
const bootFiles = Object.keys(build);
// The template hints the data and the wasm (as="fetch") in Chromium only: WebKit does not hand such
// a hint to fetch() and would download them twice. The two scripts are hinted everywhere.
const hinted = (key, browser) => key.endsWith(".js") || browser === "chromium";

const template = readFileSync(templatePath, "utf8");
const failures = [];
if (!template.includes(`<script src="${EXPECTED_SDK}"></script>`)) failures.push(`template does not load the SDK from ${EXPECTED_SDK}`);

for (const browser of browsers)
  for (const cache of cacheModes) {
    const visits = await run(browser, cache);
    visits.forEach((visit, i) => report(browser, cache, i + 1, visit));
  }
if (failures.length) {
  console.log("\nFAIL\n" + failures.map((f) => "  - " + f).join("\n"));
  if (!reportOnly) process.exit(1);
} else console.log("\nPASS");

// Opens the page `visits` times in one browser profile; a later visit sees what the first one
// left in the HTTP cache and in IndexedDB (UnityCache). The server answers If-None-Match with 304.
async function run(browserName, cache) {
  let log = [];
  const sdk = await listen((req, res) => {
    setTimeout(() => {
      res.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store", "timing-allow-origin": "*" });
      res.end(fakeSdk(initDelay));
    }, sdkDelay);
  }, "localhost"); // another origin, like sdk.portalapp.games
  const sdkUrl = `http://localhost:${sdk.port}/sdk.umd.js`;
  const game = await listen((req, res) => {
    const url = new URL(req.url, "http://x");
    const key = url.pathname.slice(1) || "index.html";
    const entry = { key, query: url.search, dest: req.headers["sec-fetch-dest"], mode: req.headers["sec-fetch-mode"] };
    log.push(entry);
    const file = key === "index.html" ? { body: render(template, sdkUrl), type: "text/html" } : build[key];
    if (!file) return res.writeHead((entry.status = 404)).end();
    const headers = {
      "content-type": file.type,
      "cache-control": key === "index.html" || cache === "no-store" ? "no-store" : "public, max-age=86400",
      etag: `"${key}-1"`,
    };
    if (req.headers["if-none-match"] === headers.etag) return res.writeHead((entry.status = 304), headers).end();
    res.writeHead((entry.status = 200), headers);
    res.end(file.body);
  });

  const engines = { chromium, firefox, webkit };
  const browser = await engines[browserName].launch(browserName === "chromium" ? { args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] } : {});
  const context = await browser.newContext();
  const out = [];
  for (let i = 0; i < Number(args.visits ?? 1); i++) {
    log = [];
    const page = await context.newPage();
    const consoleLines = [];
    page.on("console", (m) => consoleLines.push(`${m.type()}: ${m.text()}`));
    await page.addInitScript({ path: path.join(here, "fixtures/request-log.js") });
    await page.goto(`http://127.0.0.1:${game.port}/index.html`);
    await page.waitForFunction(() => window.__runGameAt !== undefined, null, { timeout: 60000 });
    await waitQuiet(page, () => log, bootFiles);
    const browserSide = await page.evaluate(() => ({
      runGameAt: window.__runGameAt,
      initializedAt: window.__initializedAt,
      resources: performance.getEntriesByType("resource").map((e) => ({ name: e.name, initiator: e.initiatorType, start: e.startTime, end: e.responseEnd })),
      requests: window.__requestLog,
    }));
    await page.close();
    out.push({ log, consoleLines, ...browserSide });
  }
  await browser.close();
  game.server.close();
  sdk.server.close();
  return out;
}

function report(browser, cache, visit, r) {
  const sdkEntry = r.resources.find((e) => e.name.includes("/sdk.umd.js"));
  console.log(`\n== ${browser}, cache: ${cache}, visit ${visit}  (SDK response delayed ${sdkDelay} ms, initialize() ${initDelay} ms)`);
  console.log(`SDK script finished at ${ms(sdkEntry?.end)}, initialize() resolved at ${ms(r.initializedAt)}, runGame at ${ms(r.runGameAt)}`);
  console.log("file                     200s  304s  first start  hint    loader requests (kind @ time)");
  for (const key of bootFiles) {
    const hits = r.log.filter((l) => l.key === key);
    const full = hits.filter((h) => h.status === 200).length;
    const entries = r.resources.filter((e) => new URL(e.name).pathname === "/" + key);
    const first = Math.min(...entries.map((e) => e.start));
    const engine = r.requests.filter((q) => new URL(q.url).pathname === "/" + key);
    console.log(`${key.padEnd(24)} ${String(full).padStart(4)}  ${String(hits.length - full).padStart(4)}  ${ms(first).padStart(11)}  ${(entries[0]?.initiator ?? "-").padEnd(6)}  ${engine.map((q) => `${q.kind}${q.ok === false ? "(failed)" : ""} @ ${ms(q.t)}`).join(", ") || "none"}`);
    const where = `[${browser} ${cache}] ${key}`;
    if (!engine.length) failures.push(`${where}: the loader never requested it`);
    if (engine.some((q) => q.ok === false)) failures.push(`${where}: the loader's request failed`);
    if (engine.some((q) => q.t < r.runGameAt)) failures.push(`${where}: the loader requested it before runGame`);
    if (visit > 1) continue; // later visits are reported, not judged: see the README
    if (hits.length !== 1) failures.push(`${where}: ${hits.length} requests, expected 1 (${hits.map((h) => `${h.status} ${h.dest}/${h.mode}${h.query}`).join(", ")})`);
    if (hinted(key, browser) && !(first < sdkEntry?.end)) failures.push(`${where}: download started at ${ms(first)}, not before the SDK script finished (${ms(sdkEntry?.end)})`);
    if (!hinted(key, browser) && first < r.runGameAt) failures.push(`${where}: not hinted in ${browser}, yet requested before runGame`);
  }
  if (process.env.DEBUG_CONSOLE) for (const l of r.consoleLines) console.log("  | " + l.slice(0, 200));
  const unused = r.consoleLines.filter((l) => /preloaded using link preload but not used within a few seconds/.test(l));
  if (unused.length) console.log(`console: ${unused.length} "preloaded but not used within a few seconds" warnings (expected: the engine starts after initialize())`);
  for (const l of r.consoleLines.filter((l) => /preload/i.test(l) && !unused.includes(l))) {
    console.log("console " + l);
    failures.push(`[${browser} ${cache}] visit ${visit}: ${l}`);
  }
}

// Unity's template preprocessor: {{{ js-expression }}} and #if / #else / #endif lines with js expressions.
function render(text, sdkUrl) {
  const vars = {
    PRODUCT_NAME: "Preload test", COMPANY_NAME: "Portal", PRODUCT_VERSION: "1.0", WIDTH: 960, HEIGHT: 600,
    LOADER_FILENAME: "game.loader.js", DATA_FILENAME: "game.data", FRAMEWORK_FILENAME: "game.framework.js",
    CODE_FILENAME: "game.wasm", USE_WASM: true, USE_THREADS: false, SYMBOLS_FILENAME: "", DECOMPRESSION_FALLBACK: "",
  };
  const evaluate = (expr) => Function(...Object.keys(vars), `return (${expr});`)(...Object.values(vars));
  const out = [];
  const stack = [];
  for (const line of text.split("\n")) {
    const directive = line.match(/^#(if|else|endif)\b\s*(.*)$/);
    if (directive) {
      if (directive[1] === "if") stack.push(Boolean(evaluate(directive[2])));
      else if (directive[1] === "else") stack.push(!stack.pop());
      else stack.pop();
      continue;
    }
    if (stack.every(Boolean)) out.push(line);
  }
  return out
    .join("\n")
    .replace(/\{\{\{(.*?)\}\}\}/g, (_, expr) => String(evaluate(expr)))
    .replace(/<script src="https:\/\/[^"]*\/sdk\.umd\.js"><\/script>/, `<script src="${sdkUrl}"></script>`);
}

function fakeSdk(delay) {
  return `window.PortalSDK = {
  initialize: () => new Promise((resolve) => setTimeout(() => { window.__initializedAt = performance.now(); resolve(); }, ${delay})),
  initializeOverlay: async () => { window.__runGameAt = performance.now(); if (window.runGame) window.runGame(); },
  gameReady: () => {},
};`;
}

// A valid empty wasm module padded with a custom section to exactly `size` bytes.
function paddedWasm(size) {
  const leb = (n) => { const b = []; do { let x = n & 0x7f; n >>>= 7; if (n) x |= 0x80; b.push(x); } while (n); return b; };
  const name = [...Buffer.from("pad")];
  for (let payload = size - 8 - 1 - name.length - 1; payload > 0; payload--) {
    const body = 1 + name.length + payload;
    const total = 8 + 1 + leb(body).length + body;
    if (total === size) return Buffer.concat([Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 0, ...leb(body), name.length, ...name]), Buffer.alloc(payload)]);
  }
  throw new Error("cannot pad wasm to " + size);
}

async function waitQuiet(page, log, keys) {
  const deadline = Date.now() + 60000;
  let seen = -1;
  while (Date.now() < deadline) {
    const loaderDone = await page.evaluate((keys) => keys.every((k) => (window.__requestLog || []).some((q) => q.url.endsWith("/" + k) && q.done)), keys);
    if (loaderDone && log().length === seen) return;
    seen = log().length;
    await new Promise((r) => setTimeout(r, 1500));
  }
}

function listen(handler, host = "127.0.0.1") {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, host, () => resolve({ server, port: server.address().port }));
  });
}

function parseArgs(list) {
  const out = {};
  for (let i = 0; i < list.length; i++) {
    const m = list[i].match(/^--([\w-]+)$/);
    if (!m) continue;
    out[m[1]] = list[i + 1] && !list[i + 1].startsWith("--") ? list[++i] : true;
  }
  return out;
}

function ms(v) {
  return Number.isFinite(v) ? `${Math.round(v)} ms` : "-";
}
