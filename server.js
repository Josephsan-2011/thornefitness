import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { products } from "./products.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const DOWNLOAD_TTL = 60 * 60 * 24; // 24 hours

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
};

await loadEnv();

const stripeKey = () => process.env.STRIPE_SECRET_KEY || "";
const downloadSecret = () => process.env.DOWNLOAD_SECRET || "";
const origin = () =>
  (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/+$/, "");

/* ——— helpers ——— */

async function loadEnv() {
  try {
    const raw = await readFile(path.join(ROOT, ".env"), "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!match) continue;
      const value = match[2].replace(/^["']|["']$/g, "").trim();
      if (process.env[match[1]] === undefined) process.env[match[1]] = value;
    }
  } catch {
    // no .env file — environment variables are used instead
  }
}

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function send(res, status, message) {
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": Buffer.byteLength(message),
    "X-Content-Type-Options": "nosniff",
  });
  res.end(message);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 10_000) {
        reject(new Error("Request body too large"));
        req.destroy();
      }
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function sign(productId, expires) {
  return crypto
    .createHmac("sha256", downloadSecret())
    .update(`${productId}.${expires}`)
    .digest("hex");
}

function signatureMatches(productId, expires, signature) {
  if (!downloadSecret() || !signature) return false;
  const expected = Buffer.from(sign(productId, expires), "hex");
  const given = Buffer.from(String(signature), "hex");
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

async function stripeRequest(endpoint, params) {
  const response = await fetch(`https://api.stripe.com/v1/${endpoint}`, {
    method: params ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${stripeKey()}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: params ? params.toString() : undefined,
  });

  const data = await response.json();
  if (!response.ok) {
    throw new Error(data?.error?.message || "Payment provider request failed");
  }
  return data;
}

/* ——— email delivery ——— */

// Remembers which orders were already emailed so a customer gets one email,
// even if they reload the confirmation page or the webhook fires twice.
const emailedOrders = new Map();
const EMAIL_WINDOW = 1000 * 60 * 60 * 24;

function alreadyEmailed(sessionId) {
  const at = emailedOrders.get(sessionId);
  return Boolean(at) && Date.now() - at < EMAIL_WINDOW;
}

function markEmailed(sessionId) {
  emailedOrders.set(sessionId, Date.now());
  if (emailedOrders.size > 500) {
    for (const [id, at] of emailedOrders) {
      if (Date.now() - at > EMAIL_WINDOW) emailedOrders.delete(id);
    }
  }
}

function downloadUrlFor(productId) {
  const expires = Math.floor(Date.now() / 1000) + DOWNLOAD_TTL;
  const query = new URLSearchParams({
    p: productId,
    exp: String(expires),
    sig: sign(productId, expires),
  });
  return `/api/download?${query.toString()}`;
}

async function sendDeliveryEmail({ to, productName, downloadUrl, sessionId }) {
  const token = process.env.POSTMARK_SERVER_TOKEN || "";
  const from = process.env.MAIL_FROM || "";

  if (!token || !from) {
    console.warn(
      "email: skipped — set POSTMARK_SERVER_TOKEN and MAIL_FROM to enable delivery emails.",
    );
    return false;
  }
  if (!to) {
    console.warn("email: skipped — the payment has no customer email.");
    return false;
  }
  if (alreadyEmailed(sessionId)) return true;

  const link = `${origin()}${downloadUrl}`;
  const text = [
    `Thank you for buying ${productName} from THORNE.`,
    "",
    `Download your PDF here (the link works for 24 hours):`,
    link,
    "",
    "Save the file somewhere safe. If the link has expired, reply to this email and we'll send a fresh one.",
    "",
    "THORNE",
  ].join("\n");

  const html = `<!doctype html><html><body style="margin:0;padding:32px;background:#faf9f7;font-family:Helvetica,Arial,sans-serif;color:#0c0c0c">
<div style="max-width:520px;margin:0 auto;background:#ffffff;padding:40px 36px">
<p style="margin:0 0 28px;font-size:12px;letter-spacing:4px;text-transform:uppercase;color:#9c8554">Thorne</p>
<h1 style="margin:0 0 20px;font-size:26px;font-weight:400;letter-spacing:1px">${productName}</h1>
<p style="margin:0 0 16px;font-size:15px;line-height:1.65;color:#3a3833">Thank you for your order. Your payment is confirmed and your PDF is ready.</p>
<p style="margin:0 0 32px"><a href="${link}" style="display:inline-block;padding:16px 30px;background:#0c0c0c;color:#ffffff;text-decoration:none;font-size:12px;letter-spacing:3px;text-transform:uppercase">Download PDF</a></p>
<p style="margin:0 0 16px;font-size:13px;line-height:1.6;color:#6b6862">This link works for 24 hours. Save the file somewhere safe. If the link has expired, reply to this email and we'll send a fresh one.</p>
<p style="margin:28px 0 0;font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#9c8554">Built through discipline</p>
</div>
</body></html>`;

  const response = await fetch("https://api.postmarkapp.com/email", {
    method: "POST",
    headers: {
      "X-Postmark-Server-Token": token,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      From: from,
      To: to,
      Subject: `Your THORNE download — ${productName}`,
      TextBody: text,
      HtmlBody: html,
      MessageStream: "outbound",
      TrackOpens: false,
    }),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`email provider ${response.status}: ${detail.slice(0, 200)}`);
  }

  markEmailed(sessionId);
  return true;
}

/* ——— routes ——— */

async function handleCheckout(req, res) {
  if (!stripeKey() || !downloadSecret()) {
    return json(res, 503, {
      error: "Checkout isn't connected yet. Add your payment keys to finish setup.",
    });
  }

  let payload;
  try {
    payload = JSON.parse(await readBody(req));
  } catch {
    return json(res, 400, { error: "Invalid request." });
  }

  const product = products[payload?.productId];
  if (!product) return json(res, 400, { error: "Unknown product." });

  const params = new URLSearchParams({
    mode: "payment",
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": "usd",
    "line_items[0][price_data][unit_amount]": String(product.price),
    "line_items[0][price_data][product_data][name]": `THORNE — ${product.name}`,
    "metadata[productId]": payload.productId,
    success_url: `${origin()}/success.html?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin()}/#training`,
  });

  try {
    const session = await stripeRequest("checkout/sessions", params);
    return json(res, 200, { url: session.url });
  } catch (error) {
    console.error("checkout:", error.message);
    return json(res, 502, { error: "Checkout could not be started. Please try again." });
  }
}

async function handleOrder(url, res) {
  if (!stripeKey() || !downloadSecret()) {
    return json(res, 503, { error: "Order lookup isn't available yet." });
  }

  const sessionId = url.searchParams.get("session_id") || "";
  if (!/^cs_(test_|live_)?[A-Za-z0-9_]{8,}$/.test(sessionId)) {
    return json(res, 400, { error: "That order link isn't valid." });
  }

  let session;
  try {
    session = await stripeRequest(
      `checkout/sessions/${encodeURIComponent(sessionId)}`,
      null,
    );
  } catch (error) {
    console.error("order:", error.message);
    return json(res, 404, { error: "We couldn't find that order." });
  }

  if (session.payment_status !== "paid") {
    return json(res, 402, { error: "This order hasn't been paid." });
  }

  const productId = session.metadata?.productId;
  const product = products[productId];
  if (!product) return json(res, 404, { error: "We couldn't find that product." });

  const downloadUrl = downloadUrlFor(productId);
  const email = session.customer_details?.email || session.customer_email || "";

  let emailSent = false;
  try {
    emailSent = await sendDeliveryEmail({
      to: email,
      productName: product.name,
      downloadUrl,
      sessionId,
    });
  } catch (error) {
    console.error("order email:", error.message);
  }

  return json(res, 200, {
    product: product.name,
    email,
    emailSent,
    downloads: [{ url: downloadUrl }],
  });
}

async function handleWebhook(req, res) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET || "";
  if (!secret) {
    return json(res, 503, { error: "Webhook isn't configured yet." });
  }

  const raw = await readBody(req);
  const header = String(req.headers["stripe-signature"] || "");
  const parts = {};
  for (const chunk of header.split(",")) {
    const [key, value] = chunk.split("=");
    if (key && value) parts[key.trim()] = value.trim();
  }

  const timestamp = Number(parts.t);
  const signature = parts.v1 || "";
  if (!timestamp || !signature) return json(res, 400, { error: "Missing signature." });

  // Stripe sends the signing timestamp; reject anything older than 5 minutes.
  if (Math.abs(Date.now() / 1000 - timestamp) > 300) {
    return json(res, 400, { error: "Signature is too old." });
  }

  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${parts.t}.${raw}`)
    .digest("hex");
  const given = Buffer.from(signature, "utf8");
  const wanted = Buffer.from(expected, "utf8");
  if (wanted.length !== given.length || !crypto.timingSafeEqual(wanted, given)) {
    return json(res, 400, { error: "Invalid signature." });
  }

  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    return json(res, 400, { error: "Invalid payload." });
  }

  if (event?.type === "checkout.session.completed") {
    const session = event.data?.object || {};
    const productId = session.metadata?.productId;
    const product = products[productId];

    if (product && session.payment_status === "paid") {
      const email = session.customer_details?.email || session.customer_email || "";
      try {
        await sendDeliveryEmail({
          to: email,
          productName: product.name,
          downloadUrl: downloadUrlFor(productId),
          sessionId: session.id || "unknown",
        });
      } catch (error) {
        console.error("webhook email:", error.message);
      }
    }
  }

  return json(res, 200, { received: true });
}

async function handleDownload(url, res) {
  const productId = url.searchParams.get("p") || "";
  const expires = Number(url.searchParams.get("exp"));
  const signature = url.searchParams.get("sig") || "";

  if (!Number.isFinite(expires) || expires < Math.floor(Date.now() / 1000)) {
    return send(res, 403, "This download link has expired.");
  }
  if (!signatureMatches(productId, expires, signature)) {
    return send(res, 403, "This download link isn't valid.");
  }

  const product = products[productId];
  if (!product) return send(res, 404, "Product not found.");

  const file = path.join(ROOT, "digital", product.file);
  let info;
  try {
    info = await stat(file);
  } catch {
    return send(res, 404, "The file for this product hasn't been added yet.");
  }

  const filename = `THORNE-${product.name.replace(/[^A-Za-z0-9]+/g, "-")}.pdf`;
  res.writeHead(200, {
    "Content-Type": "application/pdf",
    "Content-Length": info.size,
    "Content-Disposition": `attachment; filename="${filename}"`,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  createReadStream(file).pipe(res);
}

async function serveStatic(req, res, pathname) {
  let relative = decodeURIComponent(pathname);
  if (relative === "/") relative = "/index.html";

  // Only the site's own files are public. Product files and server code are not.
  const allowed =
    ["/index.html", "/success.html", "/policies.html", "/favicon.ico"].includes(relative) ||
    /^\/(css|js|images)\/[A-Za-z0-9._-]+$/.test(relative);

  if (!allowed || relative.split("/").some((part) => part.startsWith("."))) {
    return send(res, 404, "Not found.");
  }

  const file = path.join(ROOT, relative);
  let info;
  try {
    info = await stat(file);
  } catch {
    return send(res, 404, "Not found.");
  }
  if (!info.isFile()) return send(res, 404, "Not found.");

  const ext = path.extname(file).toLowerCase();
  res.writeHead(200, {
    "Content-Type": MIME[ext] || "application/octet-stream",
    "Content-Length": info.size,
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
  });
  if (req.method === "HEAD") return res.end();
  createReadStream(file).pipe(res);
}

/* ——— server ——— */

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  try {
    if (url.pathname === "/api/checkout") {
      if (req.method !== "POST") return json(res, 405, { error: "Method not allowed." });
      return await handleCheckout(req, res);
    }

    if (url.pathname === "/api/webhooks/stripe") {
      if (req.method !== "POST") return json(res, 405, { error: "Method not allowed." });
      return await handleWebhook(req, res);
    }

    if (url.pathname === "/api/order") {
      if (req.method !== "GET") return json(res, 405, { error: "Method not allowed." });
      return await handleOrder(url, res);
    }

    if (url.pathname === "/api/download") {
      if (req.method !== "GET") return json(res, 405, { error: "Method not allowed." });
      return await handleDownload(url, res);
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      return send(res, 405, "Method not allowed.");
    }

    return await serveStatic(req, res, url.pathname);
  } catch (error) {
    console.error("request:", error);
    return json(res, 500, { error: "Something went wrong." });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`THORNE running on http://localhost:${PORT}`);
});
