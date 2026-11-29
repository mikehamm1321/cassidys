// Browser verification using the project's existing ws package and Chromium CDP.
// Start Chromium with --remote-debugging-port=9222 and serve redesign/prototype
// on port 8792 before running: node scripts/verify-redesign.mjs
import WebSocket from "ws";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";

const APP = process.env.REDESIGN_APP_URL || "http://127.0.0.1:5000";
const PROTOTYPE = "http://127.0.0.1:8792";
const output = "/tmp/cassidys-redesign-verification";
await mkdir(output, { recursive: true });
const target = await (await fetch("http://127.0.0.1:9222/json/new?about:blank", { method: "PUT" })).json();
const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise(resolve => socket.once("open", resolve));
let serial = 0;
const pending = new Map();
const browserErrors = [];
const resourceErrors = [];
socket.on("message", raw => {
  const message = JSON.parse(raw.toString());
  if (message.id) {
    const item = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) item?.reject(new Error(message.error.message));
    else item?.resolve(message.result);
  } else if (message.method === "Runtime.exceptionThrown") {
    browserErrors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
  } else if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") {
    browserErrors.push(message.params.args.map(x => x.value || x.description).join(" "));
  } else if (message.method === "Network.responseReceived") {
    const response = message.params.response;
    if (response.status >= 400 && response.url.startsWith(APP)) {
      resourceErrors.push({ url: response.url, status: response.status });
    }
  }
});
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++serial;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
  return result.result.value;
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function navigate(url) {
  await send("Page.navigate", { url });
  for (let attempt = 0; attempt < 80; attempt++) {
    if (await evaluate(`location.href.startsWith(${JSON.stringify(url)}) && document.readyState !== "loading" && !!document.querySelector("main")`)) break;
    await sleep(100);
    if (attempt === 79) throw new Error(`Navigation timed out: ${url}`);
  }
  await evaluate("Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 7000))]).then(() => true)");
  await sleep(450);
}
const measure = `(() => {
  const box = e => { const r=e.getBoundingClientRect(); return [r.x,r.y,r.width,r.height].map(n=>Math.round(n*100)/100); };
  const selectors = [".cp-topbar",".cp-header","main",".cp-hero",".cp-hero__photo",".cp-bento",
    ".cp-night",".cp-merch",".cp-pagehead",".cp-catnav",".cp-byo",".cp-pies",".cp-cols",
    ".cp-callout",".cp-orderband",".cp-about",".cp-family",".cp-quality",".cp-sheet",
    ".cp-visit",".cp-footer",".cp-actionbar"];
  return {
    width: innerWidth, scrollWidth: document.documentElement.scrollWidth,
    headerPosition: getComputedStyle(document.querySelector(".cp-header")).position,
    actionDisplay: getComputedStyle(document.querySelector(".cp-actionbar")).display,
    status: document.querySelector(".cp-status").dataset.state,
    statusText: document.querySelector("[data-cp-status-text]").textContent.trim(),
    highlightedHours: document.querySelectorAll(".cp-hours .is-today").length,
    title: document.title,
    boxes: Object.fromEntries(selectors.map(s=>[s,[...document.querySelectorAll(s)].map(box)])),
    fonts: [...document.fonts].filter(f=>f.status==="loaded").map(f=>f.family),
    hiddenContent: [...document.querySelectorAll("main section")].filter(e=>getComputedStyle(e).opacity==="0").length,
    loadedImages: [...document.images].filter(i=>i.complete && i.naturalWidth===0).map(i=>i.src)
  };
})()`;
await Promise.all([send("Page.enable"), send("Runtime.enable"), send("Network.enable")]);
await send("Emulation.setTimezoneOverride", { timezoneId: "America/Los_Angeles" });
const routes = [["/", "index.html"], ["/menu", "menu.html"], ["/about", "about.html"], ["/full-menu", "full-menu.html"]];
const report = [];
const differences = [];
try {
  for (const width of [375, 768, 1440]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height: width === 375 ? 900 : 1000, deviceScaleFactor: 1, mobile: false });
    for (const [route, file] of routes) {
      await navigate(`${PROTOTYPE}/${file}`);
      const prototype = await evaluate(measure);
      await navigate(`${APP}${route}`);
      const actual = await evaluate(measure);
      assert(actual.scrollWidth <= width, `${route} at ${width}: horizontal overflow ${actual.scrollWidth}`);
      assert.equal(actual.headerPosition, width >= 900 ? "sticky" : "relative", `${route}: header breakpoint`);
      assert.equal(actual.actionDisplay === "none", width >= 900, `${route}: mobile action bar breakpoint`);
      assert(["open", "closed"].includes(actual.status), `${route}: live status missing`);
      assert.equal(actual.highlightedHours, 1, `${route}: today's hours highlight`);
      assert.equal(actual.hiddenContent, 0, `${route}: opacity-zero section`);
      assert.deepEqual(actual.loadedImages, [], `${route}: failed image`);
      for (const selector of Object.keys(actual.boxes)) {
        // The user requested homepage carousels after approving the static port.
        if (route === "/") continue;
        const expectedBoxes = prototype.boxes[selector];
        const actualBoxes = actual.boxes[selector];
        if (expectedBoxes.length !== actualBoxes.length) {
          differences.push({ route, width, selector, expectedCount: expectedBoxes.length, actualCount: actualBoxes.length });
          continue;
        }
        actualBoxes.forEach((box, i) => {
          const delta = box.map((n, j) => Math.abs(n - expectedBoxes[i][j]));
          if (Math.max(...delta) > 2) differences.push({ route, width, selector, index: i, expected: expectedBoxes[i], actual: box, delta });
        });
      }
      const screenshot = await send("Page.captureScreenshot", { format: "jpeg", quality: 85, captureBeyondViewport: false });
      await writeFile(`${output}/${file.replace(".html", "")}-${width}.jpg`, Buffer.from(screenshot.data, "base64"));
      const actions = await evaluate(`(() => {
        const a = [...document.querySelectorAll("a")];
        return {phone:a.filter(x=>x.getAttribute("href")==="tel:+18317242271").length,
          shop:a.filter(x=>x.href==="https://fb1bgw-0t.myshopify.com/").every(x=>x.target==="_blank" && x.rel.includes("noopener") && x.rel.includes("noreferrer")),
          maps:a.filter(x=>x.href==="https://g.co/kgs/v9bqfdJ").every(x=>x.target==="_blank"),
          active:[...document.querySelectorAll(".cp-header nav a[aria-current=page]")].map(x=>x.getAttribute("href")),
          actionBottom:parseFloat(getComputedStyle(document.querySelector(".cp-actionbar")).bottom),
          bodyPadding:parseFloat(getComputedStyle(document.body).paddingBottom),
          actionHeight:document.querySelector(".cp-actionbar").getBoundingClientRect().height};
      })()`);
      assert(actions.phone > 0, `${route}: real phone links missing`);
      assert(actions.shop && actions.maps, `${route}: external action target/rel`);
      assert.deepEqual(actions.active, [route === "/full-menu" ? "/menu" : route], `${route}: current navigation`);
      // The prototype includes a 1px top border in addition to its 60px actions.
      if (width < 900) assert(actions.bodyPadding + 1 >= actions.actionHeight, `${route}: action bar overlaps content ${JSON.stringify(actions)}`);
      report.push({ route, width, ...actual, actions });
      console.log(`PASS ${route.padEnd(11)} ${width}px: overflow, sticky header, action bar, live status, links, content`);
    }
  }
  // Native anchor navigation to Contact, then SPA navigation back to Menu.
  await navigate(`${APP}/`);
  await evaluate(`document.querySelector('.cp-header a[href="#contact"]').click()`);
  await sleep(900);
  assert.equal(await evaluate("location.hash"), "#contact");
  const contactTop = await evaluate(`document.getElementById("contact").getBoundingClientRect().top`);
  assert(contactTop >= 0 && contactTop < 200, `Contact did not scroll to Find Us: ${contactTop}`);
  await evaluate(`document.querySelector('.cp-header a[href="/menu"]').click()`);
  await sleep(650);
  assert.equal(await evaluate("location.pathname"), "/menu");
  assert.equal(await evaluate("document.title"), "Pizza & Sandwich Menu | Cassidy's Pizza — Watsonville, CA");
  await evaluate(`document.querySelector('.cp-catnav a[href="#appetizers"]').click()`);
  await sleep(1000);
  assert.equal(await evaluate(`document.querySelector('.cp-catnav .is-active')?.getAttribute("href")`), "#appetizers");
  console.log("PASS Contact anchor, SPA menu navigation/title, category scroll/highlight");
  assert.deepEqual(browserErrors, [], "Browser console or hydration errors");
  assert.deepEqual(resourceErrors, [], "Same-origin resource errors");
  await writeFile(`${output}/report.json`, JSON.stringify({ report, differences, browserErrors, resourceErrors }, null, 2));
  if (differences.length) {
    console.log(JSON.stringify(differences, null, 2));
    throw new Error(`${differences.length} prototype geometry differences`);
  }
  console.log("PASS Prototype geometry at 375, 768, 1440 px on Menu, About, Full Menu (Home intentionally customized)");
  console.log("PASS No hydration/console errors or same-origin resource failures");
} finally {
  await send("Page.close");
  socket.close();
}