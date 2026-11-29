// Uses existing ws + Chromium CDP; no additional browser-test dependencies.
import WebSocket from "ws";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";

const target = await (await fetch("http://127.0.0.1:9222/json/new?about:blank", { method: "PUT" })).json();
const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise(resolve => socket.once("open", resolve));
let id = 0;
const pending = new Map();
const errors = [];
socket.on("message", raw => {
  const m = JSON.parse(raw.toString());
  if (m.id) {
    const p = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) p?.reject(new Error(m.error.message));
    else p?.resolve(m.result);
  } else if (m.method === "Runtime.exceptionThrown") {
    errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  } else if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") {
    errors.push(m.params.args.map(a => a.value || a.description).join(" "));
  }
});
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const n = ++id;
    pending.set(n, { resolve, reject });
    socket.send(JSON.stringify({ id: n, method, params }));
  });
}
async function evaluate(expression) {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
  return r.result.value;
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const root = index => `document.querySelectorAll(".cp-home-carousel")[${index}]`;
const selected = index => evaluate(`[...${root(index)}.querySelectorAll(".cp-home-carousel__dots button")].findIndex(b=>b.getAttribute("aria-current")==="true")`);
await Promise.all([send("Page.enable"), send("Runtime.enable")]);
await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
await mkdir("/tmp/home-carousel-checks", { recursive: true });
try {
  for (const width of [375, 768, 1440]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height: 1000, deviceScaleFactor: 1, mobile: false });
    await send("Page.navigate", { url: "http://127.0.0.1:5000/" });
    for (let i = 0; i < 80; i++) {
      if (await evaluate(`document.readyState !== "loading" && document.querySelectorAll(".cp-home-carousel").length===3`)) break;
      await sleep(100);
    }
    await evaluate("document.fonts.ready.then(()=>true)");
    await sleep(500);
    assert.equal(await evaluate("document.documentElement.scrollWidth <= innerWidth"), true, `${width}: overflow`);
    assert.equal(await evaluate(`document.querySelectorAll(".cp-tile__num").length`), 0);
    assert.equal(await evaluate(`document.querySelectorAll(".cp-home-carousel__toggle").length`), 0);
    assert.equal(await evaluate(`document.getElementById("beer-title").textContent.trim()`), "Premium beer selection");
    assert.equal(await evaluate(`document.querySelectorAll(".cp-taplist").length`), 0);
    assert.deepEqual(await evaluate(`[...document.querySelectorAll(".cp-home-carousel figcaption")].map(e=>e.textContent.trim())`),
      ["Fresh Ingredients", "Local Favorite", "Spacious Dining"]);
    assert.deepEqual(await evaluate(`[...document.querySelectorAll(".cp-home-carousel")].map(e=>e.querySelectorAll(".cp-home-carousel__slide").length)`), [3, 2, 3]);
    for (let i = 0; i < 3; i++) {
      await evaluate(`${root(i)}.scrollIntoView({behavior:"instant",block:"center"})`);
      await sleep(200);
      assert.equal(await selected(i), 0);
      await evaluate(`${root(i)}.querySelector('button[aria-label^="Next"]').click()`);
      await sleep(600);
      assert.equal(await selected(i), 1, `${width}: carousel ${i} next`);
      await evaluate(`${root(i)}.querySelector('button[aria-label^="Previous"]').click()`);
      await sleep(600);
      assert.equal(await selected(i), 0, `${width}: carousel ${i} previous`);
      await evaluate(`${root(i)}.querySelectorAll(".cp-home-carousel__dots button")[1].click()`);
      await sleep(600);
      assert.equal(await selected(i), 1, `${width}: carousel ${i} dot`);
      await evaluate(`${root(i)}.focus()`);
      await send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowLeft", code: "ArrowLeft" });
      await send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowLeft", code: "ArrowLeft" });
      await sleep(600);
      assert.equal(await selected(i), 0, `${width}: carousel ${i} keyboard`);
      await evaluate("document.activeElement.blur()");
    }
    await evaluate(`${root(0)}.scrollIntoView({behavior:"instant",block:"center"})`);
    const screenshot = await send("Page.captureScreenshot", { format: "jpeg", quality: 85 });
    await writeFile(`/tmp/home-carousel-checks/commitment-${width}.jpg`, Buffer.from(screenshot.data, "base64"));
    console.log(`PASS ${width}px: three carousels, unnumbered captions, arrows, dots, keyboard, no overflow`);
  }
  // A real touch drag on the mobile viewport.
  await send("Emulation.setDeviceMetricsOverride", { width: 375, height: 1000, deviceScaleFactor: 1, mobile: false });
  // Reload after resizing so scroll anchoring cannot preserve the desktop position.
  await send("Page.navigate", { url: "http://127.0.0.1:5000/" });
  await sleep(1200);
  await evaluate("document.fonts.ready.then(()=>true)");
  await evaluate(`${root(0)}.scrollIntoView({behavior:"instant",block:"center"})`);
  await sleep(500);
  const box = await evaluate(`(() => { const r=${root(0)}.querySelector(".cp-home-carousel__viewport").getBoundingClientRect(); return {x:r.x+r.width*.8,y:r.y+r.height*.5}; })()`);
  assert(box.y > 0 && box.y < 1000, "Touch target must be in the viewport");
  await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x, y: box.y }] });
  for (let step = 1; step <= 6; step++) {
    await send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: box.x - step * 30, y: box.y }] });
    await sleep(35);
  }
  await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(800);
  assert.notEqual(await selected(0), 0, "Touch swipe");
  console.log("PASS Mobile touch swipe");
  // Reduced motion prevents automatic rotation even while visible.
  const reducedSelected = await selected(0);
  await sleep(7100);
  assert.equal(await selected(0), reducedSelected);
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] });
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
  await sleep(7100);
  assert.notEqual(await selected(0), reducedSelected, "Automatic rotation");
  await evaluate(`${root(0)}.focus()`);
  const pausedSelected = await selected(0);
  await sleep(7100);
  assert.equal(await selected(0), pausedSelected, "Focus pauses automatic rotation");
  assert.equal(await evaluate(`[...document.querySelectorAll(".cp-home-carousel--merch a")].every(a=>a.href==="https://fb1bgw-0t.myshopify.com/" && a.target==="_blank" && a.rel.includes("noopener") && a.rel.includes("noreferrer"))`), true);
  assert.deepEqual(errors, [], "Hydration or console errors");
  console.log("PASS Autoplay, focus pause, reduced-motion preference, Shopify links, no pause buttons or beer list, no hydration/console errors");
} finally {
  await send("Page.close");
  socket.close();
}