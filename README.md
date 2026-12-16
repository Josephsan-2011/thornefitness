# THORNE

One-page store for two training PDFs (Muscle Development $59, Fitness & Conditioning $49).
Payments go through Stripe hosted Checkout. Download links are signed and expire after 24 hours.
Delivery emails go through Postmark.

## What is here

| Path | What it is |
| --- | --- |
| `index.html`, `success.html`, `policies.html` | The pages |
| `css/`, `js/`, `images/` | Styles, scripts and photos |
| `products.js` | Product names and prices (in cents) |
| `server.js`, `package.json` | Node server: checkout, order check, signed downloads, Stripe webhook, email |
| `site/worker.js` | The same server written for Cloudflare Workers (this runs the live site) |
| `digital/` | The two paid PDFs. **Not in this repo — keep them private.** |
| `.env.example` | List of the keys the server needs |

## Run it on your computer

```bash
npm start
```

Then open http://localhost:3000. Put the two PDFs in a `digital/` folder as
`digital/muscle-development.pdf` and `digital/fitness-conditioning.pdf`.

Copy `.env.example` to `.env` and fill in the keys to turn on payments and email:

- `STRIPE_SECRET_KEY` — from https://dashboard.stripe.com/apikeys (use the test key first)
- `DOWNLOAD_SECRET` — any long random string (`openssl rand -hex 32`)
- `BASE_URL` — the public address of the site, no trailing slash
- `POSTMARK_SERVER_TOKEN` and `MAIL_FROM` — from https://account.postmarkapp.com
- `STRIPE_WEBHOOK_SECRET` — from https://dashboard.stripe.com/webhooks
  (endpoint: `https://your-address/api/webhooks/stripe`, event: `checkout.session.completed`)

Without the keys the site still loads, and the Purchase button says checkout is not connected yet.

## Keep private

- Never commit `.env`, `.secrets/` or the `digital/` PDFs. They are in `.gitignore`.
- The live site is built from a Worker bundle that carries the PDFs inside it. That bundle is NOT
  in this public repo for the same reason.
- GitHub Pages cannot run `server.js`, so payments and downloads will not work on Pages.
  Use a host that runs Node (Render, Railway, Fly.io) or Cloudflare Workers.
