/**
 * Dexite inquiry Worker.
 *
 * POST /api/inquiry takes the website inquiry form and sends ONE email to the
 * Dexite inbox (env.TO_ADDRESS, the Zoho mailbox). It sends nothing to the person
 * who fills in the form. The email binding is locked to one destination address
 * in wrangler.jsonc, so the Worker cannot send to any other address.
 *
 * Spam checks, in order: method, size, origin, honeypot, fill time, rate limit,
 * Turnstile (when TURNSTILE_SECRET is set), field rules.
 */

export const LIMITS = {
  bodyBytes: 16_384,
  name: 120,
  email: 254,
  business: 160,
  website: 300,
  service: 120,
  otherService: 800,
  timeline: 120,
  phone: 40,
  budget: 120,
  goals: 1_200,
  contactMethod: 40,
  location: 120,
  referral: 160,
  role: 60,
  roleOther: 120,
  colorScheme: 120,
  icon: 120,
  message: 4_000,
  minFillMs: 3_000,
  maxFillMs: 24 * 60 * 60 * 1000,
  turnstileToken: 2_048,
};

/** Suggested service labels. The Worker accepts any label up to 120 characters, so the page can change them. */
export const SERVICES = [
  "A new website",
  "A website redesign",
  "Website updates or support",
  "Branding or marketing materials",
  "I have something else in mind",
  "Be Found",
  "Be Known",
  "Be Remembered",
];

const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
// Practical email check (not full RFC 5322): one @, no spaces, a dot in the domain.
const EMAIL_RE = /^[^\s@"<>(),;:\\[\]]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
// Control characters except tab and newline (used for header-injection safety too).
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

function json(status, body, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra },
  });
}

function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function corsHeaders(origin, env) {
  if (!origin || !allowedOrigins(env).includes(origin)) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
}

/** Trims, normalizes and removes control characters. Newlines stay only when multiline. */
export function clean(value, multiline = false) {
  if (typeof value !== "string") return "";
  let text = value.normalize("NFC").replace(CONTROL_RE, "").replace(/\r\n?/g, "\n");
  if (!multiline) text = text.replace(/\s+/g, " ");
  return text.trim();
}

/** Reads JSON or form data into a plain object of strings. Returns null when it cannot. */
async function readBody(request) {
  const type = (request.headers.get("content-type") || "").toLowerCase();
  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > LIMITS.bodyBytes) return { tooLarge: true };
  if (type.startsWith("application/json")) {
    try {
      const data = JSON.parse(raw);
      return data && typeof data === "object" && !Array.isArray(data) ? { data } : null;
    } catch {
      return null;
    }
  }
  if (type.startsWith("application/x-www-form-urlencoded")) {
    return { data: Object.fromEntries(new URLSearchParams(raw)) };
  }
  return null;
}

/** Checks the fields. Returns { value } or { errors }. Pure, so tests can call it. */
export function validate(data, now = Date.now()) {
  const errors = {};
  const field = (key, max, { multiline = false, required = false } = {}) => {
    const raw = data[key];
    if (raw !== undefined && raw !== null && typeof raw !== "string" && typeof raw !== "number") {
      errors[key] = "Please check this field.";
      return "";
    }
    const value = clean(raw === undefined || raw === null ? "" : String(raw), multiline);
    if (required && !value) errors[key] = "Please fill in this field.";
    else if ([...value].length > max) errors[key] = `Please use ${max} characters or fewer.`;
    return value;
  };

  const name = field("name", LIMITS.name, { required: true });
  const email = field("email", LIMITS.email, { required: true });
  const business = field("business", LIMITS.business);
  const website = field("website", LIMITS.website);
  const service = field("service", LIMITS.service);
  const otherService = field("otherService", LIMITS.otherService, { multiline: true });
  const timeline = field("timeline", LIMITS.timeline);
  const phone = field("phone", LIMITS.phone, { required: true });
  const role = field("role", LIMITS.role);
  const roleOther = field("roleOther", LIMITS.roleOther);
  const colorScheme = field("colorScheme", LIMITS.colorScheme);
  const icon = field("icon", LIMITS.icon);
  const budget = field("budget", LIMITS.budget);
  const goals = field("goals", LIMITS.goals, { multiline: true });
  const contactMethod = field("contactMethod", LIMITS.contactMethod);
  const location = field("location", LIMITS.location);
  const referral = field("referral", LIMITS.referral);
  // The current page calls the message "brief"; other pages can use "message".
  const message = field(data.message !== undefined ? "message" : "brief", LIMITS.message, { multiline: true });

  if (name && !/\p{L}/u.test(name)) errors.name = "Please enter a name with letters.";
  if (email && !errors.email && !EMAIL_RE.test(email)) errors.email = "Please enter a valid email address.";
  if (phone && !/^[0-9+()\-.\s]{7,40}$/.test(phone)) errors.phone = "Please enter a phone number with digits only.";
  if (service === "I have something else in mind" && !otherService) errors.otherService = "Please tell us what you have in mind.";
  if (website && /[<>"\s]/.test(website)) errors.website = "Please enter a web address without spaces.";

  if (Object.keys(errors).length) return { errors };
  return {
    value: {
      name,
      email,
      business,
      website,
      service,
      otherService: service === "I have something else in mind" ? otherService : "",
      timeline,
      phone,
      role,
      roleOther,
      colorScheme,
      icon,
      budget,
      goals,
      contactMethod,
      location,
      referral,
      message,
      receivedAt: new Date(now).toISOString(),
    },
  };
}

/** Bot checks that need no outside service. Returns a reason string, or "" when the request looks human. */
export function botReason(data, now = Date.now()) {
  // Honeypot: a hidden field that people never see. Bots fill it.
  if (typeof data.company_url === "string" && data.company_url.trim() !== "") return "honeypot";
  const started = Number(data.startedAt);
  if (!Number.isFinite(started)) return "no-start-time";
  const elapsed = now - started;
  if (elapsed < LIMITS.minFillMs) return "too-fast";
  if (elapsed > LIMITS.maxFillMs) return "too-old";
  return "";
}

export function buildEmail(v, env) {
  const who = v.business ? `${v.name} (${v.business})` : v.name;
  // Subject is one line: clean() already removed newlines and control characters.
  const subject = `Website inquiry: ${who}`.slice(0, 180);
  const lines = [
    "New inquiry from the Dexite website.",
    "",
    `Name: ${v.name}`,
    `Email: ${v.email}`,
    `Phone: ${v.phone}`,
    ...(v.role ? [`Role: ${v.role}${v.roleOther ? ` (${v.roleOther})` : ""}`] : v.roleOther ? [`Role: ${v.roleOther}`] : []),
    ...(v.business ? [`Business: ${v.business}`] : []),
    ...(v.website ? [`Current website: ${v.website}`] : []),
    ...(v.service ? [`Service: ${v.service}`] : []),
    ...(v.otherService ? [`Other request: ${v.otherService}`] : []),
    ...(v.timeline ? [`Timeline: ${v.timeline}`] : []),
    ...(v.colorScheme ? [`Sample colour scheme they chose: ${v.colorScheme}`] : []),
    ...(v.icon ? [`Sample icon they chose: ${v.icon}`] : []),
    ...(v.contactMethod ? [`Best way to reach them: ${v.contactMethod}`] : []),
    ...(v.location ? [`Location: ${v.location}`] : []),
    ...(v.budget ? [`Budget: ${v.budget}`] : []),
    ...(v.referral ? [`How they found Dexite: ${v.referral}`] : []),
    ...(v.goals ? ["", "Goals:", v.goals] : []),
    ...(v.message ? ["", "Project details:", v.message] : []),
    "",
    `Received: ${v.receivedAt}`,
    "",
    "Press Reply to answer this person. The website did not send them any email.",
  ];
  return {
    from: { email: env.FROM_ADDRESS, name: "Dexite website" },
    to: env.TO_ADDRESS,
    replyTo: { email: v.email, name: v.name },
    subject,
    text: lines.join("\n"),
  };
}

export async function verifyTurnstile(env, token, ip, fetchImpl = fetch) {
  if (!env.TURNSTILE_SECRET) return "skipped";
  if (typeof token !== "string" || !token || token.length > LIMITS.turnstileToken) return "rejected";
  const form = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token });
  if (ip) form.set("remoteip", ip);
  try {
    const res = await fetchImpl(SITEVERIFY_URL, { method: "POST", body: form });
    if (!res.ok) return "unavailable";
    const answer = await res.json();
    if (answer.success !== true) return "rejected";
    if (env.TURNSTILE_HOSTNAME && answer.hostname !== env.TURNSTILE_HOSTNAME) return "rejected";
    return "ok";
  } catch {
    return "unavailable";
  }
}

function log(event, detail = {}) {
  // No form content in logs: only the event and a short reason.
  console.log(JSON.stringify({ event, ...detail }));
}

export async function handleInquiry(request, env, deps = {}) {
  const now = deps.now ? deps.now() : Date.now();
  const origin = request.headers.get("origin");
  const cors = corsHeaders(origin, env);

  if (request.method === "OPTIONS") {
    return cors["access-control-allow-origin"] ? new Response(null, { status: 204, headers: cors }) : new Response(null, { status: 403 });
  }
  if (request.method !== "POST") return json(405, { ok: false, error: "Use POST." }, { allow: "POST, OPTIONS", ...cors });

  // Browsers always send Origin on a cross-site or same-site POST from fetch or a form.
  if (!origin || !allowedOrigins(env).includes(origin)) {
    log("inquiry.refused", { reason: "origin" });
    return json(403, { ok: false, error: "This form works only on the Dexite website." });
  }

  const length = Number(request.headers.get("content-length") || 0);
  if (length > LIMITS.bodyBytes) return json(413, { ok: false, error: "The message is too long." }, cors);

  const body = await readBody(request);
  if (!body) return json(415, { ok: false, error: "Send the form as JSON or form data." }, cors);
  if (body.tooLarge) return json(413, { ok: false, error: "The message is too long." }, cors);
  const data = body.data;

  const bot = botReason(data, now);
  if (bot) {
    log("inquiry.dropped", { reason: bot });
    // Same answer as a real send, so bots learn nothing. Nothing is sent.
    if (bot === "honeypot") return json(200, { ok: true }, cors);
    if (bot === "too-fast") return json(400, { ok: false, error: "That was very fast. Please wait a few seconds, then send again." }, cors);
    return json(400, { ok: false, error: "Please reload the page and try again." }, cors);
  }

  const ip = request.headers.get("cf-connecting-ip") || "";
  if (env.RATE_LIMIT) {
    const { success } = await env.RATE_LIMIT.limit({ key: `inquiry:${ip || "unknown"}` });
    if (!success) {
      log("inquiry.refused", { reason: "rate-limit" });
      return json(429, { ok: false, error: "Too many messages. Please wait a minute, or email dex@dexite.dev." }, { "retry-after": "60", ...cors });
    }
  }

  const turnstile = await verifyTurnstile(env, data.turnstileToken, ip, deps.fetch);
  if (turnstile === "rejected") return json(400, { ok: false, error: "Please complete the check and try again.", fields: { turnstileToken: "Please try again." } }, cors);
  if (turnstile === "unavailable") {
    log("inquiry.error", { reason: "turnstile-unavailable" });
    return json(503, { ok: false, error: "We could not check the form. Please email dex@dexite.dev." }, cors);
  }

  const checked = validate(data, now);
  if (checked.errors) return json(422, { ok: false, error: "Please check the form.", fields: checked.errors }, cors);

  if (!env.EMAIL || !env.TO_ADDRESS || !env.FROM_ADDRESS) {
    log("inquiry.error", { reason: "email-not-configured" });
    return json(503, { ok: false, error: "The form is not ready yet. Please email dex@dexite.dev." }, cors);
  }

  try {
    const result = await env.EMAIL.send(buildEmail(checked.value, env));
    log("inquiry.sent", { messageId: result && result.messageId ? String(result.messageId) : "" });
  } catch (err) {
    log("inquiry.error", { reason: "send-failed", code: String((err && (err.code || err.name)) || "unknown") });
    return json(502, { ok: false, error: "We could not send your message. Please email dex@dexite.dev." }, cors);
  }
  return json(200, { ok: true }, cors);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/inquiry" || url.pathname === "/api/inquiry/") return handleInquiry(request, env);
    if (url.pathname === "/api/inquiry/health") {
      return json(200, { ok: true, email: Boolean(env.EMAIL), turnstile: Boolean(env.TURNSTILE_SECRET), rateLimit: Boolean(env.RATE_LIMIT) });
    }
    return json(404, { ok: false, error: "Not found." });
  },
};
