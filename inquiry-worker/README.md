# Dexite inquiry Worker

This Worker receives the inquiry form of dexite.dev.
It sends each inquiry as one email to the Dexite Zoho inbox, dex@dexite.dev.
It sends no email to the person who fills in the form.

## How it works

1. The page sends the form to `POST /api/inquiry` (same site, no extra domain).
2. The Worker does these checks, in this order:
   - The request must come from https://dexite.dev or https://www.dexite.dev.
   - The body must be 16 KB or less.
   - A hidden "honeypot" field must be empty. Bots fill it. People do not see it.
   - The form must be open for 3 seconds or more, and for 24 hours or less.
   - One IP address can send 3 inquiries in each minute, at most.
   - Turnstile (Cloudflare's free bot check) must pass, if `TURNSTILE_SECRET` is set.
   - The fields must be correct: name, email and phone are necessary.
3. The Worker sends the email with Cloudflare Email Service.
   The email binding is locked to one address, dex@dexite.dev.
   The Worker cannot send to a different address.
4. In Zoho, press Reply to answer the client. The reply goes to the client's address.

The Worker keeps no copy of the inquiry. The logs keep no form content.

## Form fields

| Field | Necessary | Limit |
| --- | --- | --- |
| `name` | Yes | 120 characters |
| `email` | Yes | 254 characters |
| `phone` | Yes | 7 to 40 characters: digits, spaces, + ( ) - . |
| `role` | No | 60 characters, for example "Owner", "Agent", "Others" |
| `roleOther` | No | 120 characters, the text the visitor types for "Others" |
| `colorScheme` | No | 120 characters, the sample colour scheme the visitor chose |
| `icon` | No | 120 characters, the sample icon the visitor chose |
| `business` | No | 160 characters |
| `website` | No | 300 characters |
| `service` | No | 120 characters (any label) |
| `otherService` | Only for the service "I have something else in mind" | 800 characters |
| `timeline` | No | 120 characters |
| `contactMethod` | No | 40 characters |
| `location` | No | 120 characters |
| `budget` | No | 120 characters |
| `referral` | No | 160 characters |
| `goals` | No | 1,200 characters |
| `message` (or `brief`) | No | 4,000 characters; empty or short is accepted |

The page script `/forms/inquiry-client.js` adds the hidden spam fields.
To use it, add `data-inquiry-form` to the form and load the script.

## Tests

```sh
npm test                      # 25 unit and edge-case tests, Node 22, no install
npx wrangler deploy --dry-run # configuration check
```

## Go-live steps (Dex does these; nothing is live yet)

1. In the Cloudflare dashboard, go to **Email Service** and add `dexite.dev` for **sending**.
   - This adds records on `cf-bounce.dexite.dev` only.
   - It does not change the main MX records. Zoho continues to receive mail.
   - Do NOT turn on **Email Routing** for dexite.dev. That replaces the Zoho MX records.
   - Before you add the domain, look for a `_dmarc.dexite.dev` record.
     If there is no record, Cloudflare adds `p=reject`. Tell Claude before you continue.
2. Add `dex@dexite.dev` as a **verified destination address**.
   Open the email from Cloudflare in Zoho and click the link.
   On the Workers Free plan, sending to a verified address is free.
3. (Recommended) Make a free Turnstile widget for `dexite.dev`.
   Set the secret: `npx wrangler secret put TURNSTILE_SECRET`.
   Set `TURNSTILE_HOSTNAME` to `dexite.dev` in `wrangler.jsonc`.
   Put the site key in the page.
4. Deploy: `cd inquiry-worker && npx wrangler deploy`.
5. Check: open https://dexite.dev/api/inquiry/health. All values must be `true`.
6. Send one test inquiry from the page. Look for it in the Zoho inbox.

## Cost

- Cloudflare Workers Free plan: 0 USD.
- Email Service, to a verified destination address: 0 USD on every plan.
- Rate limiting and Turnstile: 0 USD.
