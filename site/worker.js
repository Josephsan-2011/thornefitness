// THORNE — Cloudflare Worker version of server.js
// Same rules as the Node server: the PDFs are never public URLs, downloads are
// only served from signed expiring links, and nothing is handed out until the
// payment provider says the order is paid.

import { PDFS } from "./pdf-data.js";

const PRODUCTS = {
  "muscle-development": {
    name: "Muscle Development",
    price: 5900,
    fileName: "THORNE-Muscle-Development.pdf",
  },
  "fitness-conditioning": {
    name: "Fitness & Conditioning",
    price: 4900,
    fileName: "THORNE-Fitness-Conditioning.pdf",
  },
};

const DOWNLOAD_TTL = 60 * 60 * 24; // 24 hours
const encoder = new TextEncoder();

/* ——— helpers ——— */

const json = (status, payload) =>
  new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });

const text = (status, message) =>
  new Response(message + "\n", {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return [...new Uint8Array(signature)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const siteOrigin = (request, env) =>
  (env.BASE_URL || new URL(request.url).origin).replace(/\/+$/, "");

function downloadPath(productId, secret, expiresAt) {
  return signDownload(productId, secret, expiresAt).then(
    (signature) =>
      `/api/download?p=${encodeURIComponent(productId)}&exp=${expiresAt}&sig=${signature}`,
  );
}

async function signDownload(productId, secret, expiresAt) {
  return hmacHex(secret, `${productId}.${expiresAt}`);
}

async function stripeRequest(env, endpoint, params) {
  const response = await fetch(`https://api.stripe.com/v1/${endpoint}`, {
    method: params ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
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

// Per-isolate memory. Best effort: it keeps one email per order in the common case.
const emailedOrders = new Map();
const EMAIL_WINDOW = 1000 * 60 * 60 * 24;

function alreadyEmailed(sessionId) {
  const at = emailedOrders.get(sessionId);
  return Boolean(at) && Date.now() - at < EMAIL_WINDOW;
}

async function sendDeliveryEmail(env, { to, productName, downloadUrl, sessionId }) {
  const token = env.POSTMARK_SERVER_TOKEN || "";
  const from = env.MAIL_FROM || "";

  if (!token || !from) {
    console.warn("email: skipped — set POSTMARK_SERVER_TOKEN and MAIL_FROM.");
    return false;
  }
  if (!to) {
    console.warn("email: skipped — the payment has no customer email.");
    return false;
  }
  if (alreadyEmailed(sessionId)) return true;

  const body = [
    `Thank you for buying ${productName} from THORNE.`,
    "",
    "Download your PDF here (the link works for 24 hours):",
    downloadUrl,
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
<p style="margin:0 0 32px"><a href="${downloadUrl}" style="display:inline-block;padding:16px 30px;background:#0c0c0c;color:#ffffff;text-decoration:none;font-size:12px;letter-spacing:3px;text-transform:uppercase">Download PDF</a></p>
<p style="margin:0 0 16px;font-size:13px;line-height:1.6;color:#6b6862">This link works for 24 hours. Save the file somewhere safe. If the link has expired, reply to this email and we'll send a fresh one.</p>
<p style="margin:28px 0 0;font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#9c8554">Built through discipline</p>
</div></body></html>`;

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
      TextBody: body,
      HtmlBody: html,
      MessageStream: "outbound",
      TrackOpens: false,
    }),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`email provider ${response.status}: ${detail.slice(0, 200)}`);
  }

  emailedOrders.set(sessionId, Date.now());
  return true;
}

/* ——— routes ——— */

async function handleCheckout(request, env) {
  if (!env.STRIPE_SECRET_KEY || !env.DOWNLOAD_SECRET) {
    return json(503, {
      error: "Checkout isn't connected yet. Add your payment keys to finish setup.",
    });
  }

  let payload;
  try {
    payload = await request.json();
  } catch {
    return json(400, { error: "Invalid request." });
  }

  const product = PRODUCTS[payload?.productId];
  if (!product) return json(400, { error: "Unknown product." });

  const origin = siteOrigin(request, env);
  const params = new URLSearchParams({
    mode: "payment",
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": "usd",
    "line_items[0][price_data][unit_amount]": String(product.price),
    "line_items[0][price_data][product_data][name]": `THORNE — ${product.name}`,
    "metadata[productId]": payload.productId,
    success_url: `${origin}/success.html?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/#training`,
  });

  try {
    const session = await stripeRequest(env, "checkout/sessions", params);
    return json(200, { url: session.url });
  } catch (error) {
    console.error("checkout:", error.message);
    return json(502, { error: "Checkout could not be started. Please try again." });
  }
}

async function handleOrder(request, env) {
  if (!env.STRIPE_SECRET_KEY || !env.DOWNLOAD_SECRET) {
    return json(503, { error: "Order lookup isn't available yet." });
  }

  const url = new URL(request.url);
  const sessionId = url.searchParams.get("session_id") || "";
  if (!/^cs_(test_|live_)?[A-Za-z0-9_]{8,}$/.test(sessionId)) {
    return json(400, { error: "That order link isn't valid." });
  }

  let session;
  try {
    session = await stripeRequest(
      env,
      `checkout/sessions/${encodeURIComponent(sessionId)}`,
      null,
    );
  } catch (error) {
    console.error("order:", error.message);
    return json(404, { error: "We couldn't find that order." });
  }

  if (session.payment_status !== "paid") {
    return json(402, { error: "This order hasn't been paid." });
  }

  const productId = session.metadata?.productId;
  const product = PRODUCTS[productId];
  if (!product) return json(404, { error: "We couldn't find that product." });

  const expiresAt = Math.floor(Date.now() / 1000) + DOWNLOAD_TTL;
  const path = await downloadPath(productId, env.DOWNLOAD_SECRET, expiresAt);
  const origin = siteOrigin(request, env);
  const email = session.customer_details?.email || session.customer_email || "";

  let emailSent = false;
  try {
    emailSent = await sendDeliveryEmail(env, {
      to: email,
      productName: product.name,
      downloadUrl: `${origin}${path}`,
      sessionId,
    });
  } catch (error) {
    console.error("order email:", error.message);
  }

  return json(200, {
    product: product.name,
    email,
    emailSent,
    downloads: [{ url: path }],
  });
}

async function handleDownload(request, env) {
  const url = new URL(request.url);
  const productId = url.searchParams.get("p") || "";
  const expires = Number(url.searchParams.get("exp"));
  const signature = url.searchParams.get("sig") || "";

  if (!env.DOWNLOAD_SECRET) return text(403, "Downloads aren't configured yet.");
  if (!Number.isFinite(expires) || expires < Math.floor(Date.now() / 1000)) {
    return text(403, "This download link has expired.");
  }

  const expected = await signDownload(productId, env.DOWNLOAD_SECRET, expires);
  if (!constantTimeEqual(expected, signature)) {
    return text(403, "This download link isn't valid.");
  }

  const product = PRODUCTS[productId];
  if (!product || !PDFS[productId]) return text(404, "Product not found.");

  const bytes = base64ToBytes(PDFS[productId]);
  return new Response(bytes, {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Length": String(bytes.byteLength),
      "Content-Disposition": `attachment; filename="${product.fileName}"`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function handleWebhook(request, env) {
  const secret = env.STRIPE_WEBHOOK_SECRET || "";
  if (!secret) return json(503, { error: "Webhook isn't configured yet." });

  const raw = await request.text();
  const header = request.headers.get("stripe-signature") || "";
  const parts = {};
  for (const chunk of header.split(",")) {
    const [key, value] = chunk.split("=");
    if (key && value) parts[key.trim()] = value.trim();
  }

  const timestamp = Number(parts.t);
  const signature = parts.v1 || "";
  if (!timestamp || !signature) return json(400, { error: "Missing signature." });
  if (Math.abs(Date.now() / 1000 - timestamp) > 300) {
    return json(400, { error: "Signature is too old." });
  }

  const expected = await hmacHex(secret, `${parts.t}.${raw}`);
  if (!constantTimeEqual(expected, signature)) {
    return json(400, { error: "Invalid signature." });
  }

  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    return json(400, { error: "Invalid payload." });
  }

  if (event?.type === "checkout.session.completed") {
    const session = event.data?.object || {};
    const productId = session.metadata?.productId;
    const product = PRODUCTS[productId];

    if (product && session.payment_status === "paid") {
      const origin = siteOrigin(request, env);
      const expiresAt = Math.floor(Date.now() / 1000) + DOWNLOAD_TTL;
      const path = await downloadPath(productId, env.DOWNLOAD_SECRET, expiresAt);
      const email = session.customer_details?.email || session.customer_email || "";
      try {
        await sendDeliveryEmail(env, {
          to: email,
          productName: product.name,
          downloadUrl: `${origin}${path}`,
          sessionId: session.id || "unknown",
        });
      } catch (error) {
        console.error("webhook email:", error.message);
      }
    }
  }

  return json(200, { received: true });
}

/* ——— entry ——— */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    try {
      if (url.pathname === "/api/checkout") {
        if (request.method !== "POST") return json(405, { error: "Method not allowed." });
        return await handleCheckout(request, env);
      }

      if (url.pathname === "/api/order") {
        if (request.method !== "GET") return json(405, { error: "Method not allowed." });
        return await handleOrder(request, env);
      }

      if (url.pathname === "/api/download") {
        if (request.method !== "GET") return json(405, { error: "Method not allowed." });
        return await handleDownload(request, env);
      }

      if (url.pathname === "/api/webhooks/stripe") {
        if (request.method !== "POST") return json(405, { error: "Method not allowed." });
        return await handleWebhook(request, env);
      }

      // Anything under /digital/ or /api/ that isn't a known route is not public.
      if (url.pathname.startsWith("/digital/") || url.pathname.startsWith("/api/")) {
        return text(404, "Not found.");
      }

      return await env.ASSETS.fetch(request);
    } catch (error) {
      console.error("request:", error);
      return json(500, { error: "Something went wrong." });
    }
  },
};
