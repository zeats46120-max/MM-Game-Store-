"use strict";

const assert = require("node:assert/strict");
const { chromium } = require("playwright");

const base = "https://mm-game-store-staging.onrender.com";
const violations = [];
const cspConsole = [];

function withTimeout(promise, timeoutMs, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " exceeded " + timeoutMs + "ms")), timeoutMs);
    })
  ]).finally(() => clearTimeout(timer));
}

async function closeBrowserQuietly(browser) {
  if (!browser) return;
  try {
    await withTimeout(browser.close(), 10000, "Chromium close");
  } catch (_) {
    // A disconnected Chromium process must not pin CI cleanup.
  }
}

async function launchStagingPage() {
  const args = [
    "--no-sandbox",
    "--disable-gpu",
    "--disable-gpu-sandbox",
    "--disable-dev-shm-usage",
    "--disable-crashpad-for-testing",
    "--disable-background-networking",
    "--disable-extensions"
  ];
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    let candidate;
    try {
      candidate = await withTimeout(
        chromium.launch({ headless: true, timeout: 45000, dumpio: true, args }),
        50000,
        "Chromium launch"
      );
      candidate.on("disconnected", () => {
        console.warn("STAGING BROWSER: Chromium disconnected (attempt " + attempt + ")");
      });
      const page = await withTimeout(
        candidate.newPage({ viewport: { width: 1280, height: 800 } }),
        30000,
        "Chromium newPage"
      );
      console.log("STAGING BROWSER: page created on launch attempt " + attempt);
      return { browser: candidate, page };
    } catch (error) {
      lastError = error;
      if (candidate) await closeBrowserQuietly(candidate);
      console.warn("STAGING BROWSER: launch/page attempt " + attempt + " failed: " + error.message);
      if (attempt < 3) await new Promise(resolve => setTimeout(resolve, attempt * 1500));
    }
  }
  throw lastError || new Error("Unable to create staging browser page");
}

async function navigateWithTransientRetry(page, path) {
  let lastError;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      // CSP validation needs the complete page load, not an idle network.
      // The load event preserves resource execution checks while surfacing edge 429s promptly.
      const response = await page.goto(base + path, {
        waitUntil: "load",
        timeout: 60000
      });
      if (response && (response.status() === 429 || response.status() >= 500) && attempt < 4) {
        const retryAfter = response.headers()["retry-after"];
        let retryAfterMs = 0;
        if (retryAfter && /^\d+(?:\.\d+)?$/.test(retryAfter)) {
          retryAfterMs = Math.ceil(Number(retryAfter) * 1000);
        } else if (retryAfter) {
          const retryAt = Date.parse(retryAfter);
          if (Number.isFinite(retryAt)) retryAfterMs = Math.max(0, retryAt - Date.now());
        }
        const retryDelayMs = Math.max(5000 * attempt, retryAfterMs);
        if (retryDelayMs > 60000) {
          console.warn("STAGING HTTP: " + path + " returned " + response.status() +
            " with Retry-After beyond the 60s CI retry budget; preserving the response for an explicit failure");
          return response;
        }
        console.warn("STAGING HTTP: " + path + " returned " + response.status() +
          " (attempt " + attempt + "); retrying after " + retryDelayMs +
          "ms" + (response.status() === 429 ? " rate-limit backoff" : " possible free-instance cold start"));
        await new Promise(resolve => setTimeout(resolve, retryDelayMs));
        continue;
      }
      return response;
    } catch (error) {
      lastError = error;
      if (attempt === 4) throw error;
      console.warn("STAGING HTTP: navigation attempt " + attempt + " failed: " + error.message);
      await new Promise(resolve => setTimeout(resolve, 5000 * attempt));
    }
  }
  throw lastError || new Error("Staging navigation exhausted retries for " + path);
}


const crypto = require("node:crypto");
const bytes = Buffer.from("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", "base64");
const expectedHash = crypto.createHash("sha256").update(bytes).digest("hex");
const env = process.env;
const status = (response, expected, label) => {
  console.log(label + ": HTTP " + response.status());
  if (response.status() !== expected) throw Error(label + " unexpected status");
};
async function csrf(request) {
  const r = await request.get(base + "/api/csrf-token", {timeout:30000});
  status(r,200,"CSRF");
  const token = (await r.json()).csrfToken;
  if (!token) throw Error("CSRF missing");
  return token;
}
async function register(request, label, referralCode) {
  const username="r2test_"+label+"_"+crypto.randomBytes(6).toString("hex");
  const email=username+"@example.invalid";
  const password=crypto.randomBytes(24).toString("hex");
  const token=await csrf(request);
  const r=await request.post(base+"/api/customer/register",{data:{username,email,password,referralCode},headers:{"x-csrf-token":token},timeout:30000});
  status(r,200,label+" staging-only marker registration");
  const me=await request.get(base+"/api/customer/me",{timeout:30000});
  status(me,200,label+" session");
  const m=await me.json();
  if (!m.loggedIn || m.customer.email!==email) throw Error(label+" identity mismatch");
  console.log("STAGING_TEST_ID "+JSON.stringify({label,id:m.customer.id,username}));
  return await csrf(request);
}
async function main(){
  let browser, owner, other, anon;
  try {
    const launched=await launchStagingPage(); browser=launched.browser;
    const page=launched.page;
    status(await navigateWithTransientRetry(page,"/health"),200,"Staging health");
    owner=page.context();
    other=await browser.newContext();
    anon=await browser.newContext();
    const token=await register(owner.request,"owner","R2A603CC18CDF");
    await register(other.request,"other","R2B603CC18CDF");
    console.log("Staging database identity gate: PASS");
    const upload=await owner.request.post(base+"/api/customer/wallet/deposits",{headers:{"x-csrf-token":token},multipart:{amount:"5000",payment:"KBZPay",proof:{name:"STAGING-TEST-NOT-PAYMENT.png",mimeType:"image/png",buffer:bytes}},timeout:60000});
    status(upload,200,"Synthetic proof upload");
    const result=await upload.json();
    if (!result.ok || !/^\d+$/.test(String(result.depositId))) throw Error("Invalid deposit result");
    console.log("R2_TEST_DEPOSIT_ID="+result.depositId);
    const path=base+"/api/wallet/deposits/"+result.depositId+"/proof";
    const read=await owner.request.get(path,{timeout:30000});
    status(read,200,"Owner proof read");
    const body=await read.body();
    if (!body.equals(bytes)) throw Error("Proof bytes differ");
    const h=read.headers();
    if (!h["content-type"]?.startsWith("image/png") || !h["cache-control"]?.includes("no-store") || !h["cache-control"]?.includes("private")) throw Error("Private proof response headers missing");
    console.log("Exact byte match and private cache headers: PASS");
    status(await anon.request.get(path,{timeout:30000}),401,"Unauthenticated proof denial");
    status(await other.request.get(path,{timeout:30000}),404,"Other customer proof denial");
    console.log("R2_TEST_RESULT "+JSON.stringify({depositId:result.depositId,sha256:expectedHash,upload:200,ownerRead:200,anonymous:401,other:404,bytesMatch:true,privateCache:true}));
  } finally { await closeBrowserQuietly(browser); }
}
main().catch(e=>{ console.error("R2 smoke FAILED:", String(e.message).split("\n")[0]); process.exitCode=1; });
