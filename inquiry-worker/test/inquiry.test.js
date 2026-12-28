import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { handleInquiry, validate, botReason, buildEmail, clean, verifyTurnstile, LIMITS } from "../src/index.js";

const NOW = 1_800_000_000_000;
const ORIGIN = "https://dexite.dev";

function makeEnv(over = {}) {
  const sent = [];
  const env = {
    TO_ADDRESS: "dex@dexite.dev",
    FROM_ADDRESS: "website@dexite.dev",
    ALLOWED_ORIGINS: "https://dexite.dev,https://www.dexite.dev",
    EMAIL: { send: async (m) => { sent.push(m); return { messageId: "m1" }; } },
    RATE_LIMIT: { limit: async () => ({ success: true }) },
    ...over,
  };
  return { env, sent };
}

function good(over = {}) {
  return {
    name: "Maria Santos",
    email: "maria@example.ph",
    phone: "0917 123 4567",
    business: "Santos Bakery",
    website: "santosbakery.ph",
    service: "A new website",
    timeline: "In 1 month",
    message: "We need a website with our menu and a map.",
    startedAt: String(NOW - 60_000),
    company_url: "",
    ...over,
  };
}

function req(body, { origin = ORIGIN, type = "application/json", method = "POST", ip = "203.0.113.5", raw } = {}) {
  const headers = { "content-type": type, "cf-connecting-ip": ip };
  if (origin) headers.origin = origin;
  return new Request("https://dexite.dev/api/inquiry", {
    method,
    headers,
    body: method === "POST" ? (raw ?? (type.includes("json") ? JSON.stringify(body) : new URLSearchParams(body).toString())) : undefined,
  });
}

const call = (r, env, deps = {}) => handleInquiry(r, env, { now: () => NOW, ...deps });

test("a good inquiry sends ONE email, only to the Dexite inbox", async () => {
  const { env, sent } = makeEnv();
  const res = await call(req(good()), env);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "dex@dexite.dev");
  assert.equal(sent[0].cc, undefined);
  assert.equal(sent[0].bcc, undefined);
  assert.deepEqual(sent[0].replyTo, { email: "maria@example.ph", name: "Maria Santos" });
  assert.match(sent[0].subject, /^Website inquiry: Maria Santos \(Santos Bakery\)$/);
  assert.match(sent[0].text, /We need a website with our menu/);
  assert.equal(res.headers.get("access-control-allow-origin"), ORIGIN);
});

test("the client's address never appears as a recipient, whatever the body says", async () => {
  const { env, sent } = makeEnv();
  await call(req(good({ to: "victim@example.com", cc: "x@example.com", bcc: "y@example.com" })), env);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "dex@dexite.dev");
  assert.ok(!("cc" in sent[0]) && !("bcc" in sent[0]));
});

test("form-encoded body works (the current page and a no-JS post)", async () => {
  const { env, sent } = makeEnv();
  const data = good();
  delete data.message;
  data.brief = "A redesign of our old site, please.";
  const res = await call(req(data, { type: "application/x-www-form-urlencoded" }), env);
  assert.equal(res.status, 200);
  assert.match(sent[0].text, /A redesign of our old site/);
});

test("wrong or missing origin is refused and sends nothing", async () => {
  for (const origin of ["https://evil.example", null, "http://dexite.dev"]) {
    const { env, sent } = makeEnv();
    const res = await call(req(good(), { origin }), env);
    assert.equal(res.status, 403, String(origin));
    assert.equal(sent.length, 0);
  }
});

test("honeypot filled: answers ok but sends nothing", async () => {
  const { env, sent } = makeEnv();
  const res = await call(req(good({ company_url: "http://spam.example" })), env);
  assert.equal(res.status, 200);
  assert.equal(sent.length, 0);
});

test("too fast, too old or no start time: refused, nothing sent", async () => {
  for (const startedAt of [String(NOW - 500), String(NOW - LIMITS.maxFillMs - 1), "", "abc", undefined]) {
    const { env, sent } = makeEnv();
    const res = await call(req(good({ startedAt })), env);
    assert.equal(res.status, 400, String(startedAt));
    assert.equal(sent.length, 0);
  }
});

test("rate limit: 429 with retry-after, nothing sent, key uses the IP", async () => {
  let key;
  const { env, sent } = makeEnv({ RATE_LIMIT: { limit: async (o) => { key = o.key; return { success: false }; } } });
  const res = await call(req(good()), env);
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "60");
  assert.equal(key, "inquiry:203.0.113.5");
  assert.equal(sent.length, 0);
});

test("validation errors come back per field and send nothing", async () => {
  const { env, sent } = makeEnv();
  const res = await call(req(good({ name: "", email: "not-an-email", phone: "" })), env);
  assert.equal(res.status, 422);
  const body = await res.json();
  assert.ok(body.fields.name && body.fields.email && body.fields.phone);
  assert.equal(sent.length, 0);
});

test("validate: edge cases", () => {
  assert.ok(validate(good({ name: "12345" }), NOW).errors.name);
  assert.ok(validate(good({ name: "x".repeat(LIMITS.name + 1) }), NOW).errors.name);
  assert.ok(validate(good({ message: "y".repeat(LIMITS.message + 1) }), NOW).errors.message);
  assert.ok(validate(good({ email: "a@b" }), NOW).errors.email);
  assert.ok(validate(good({ email: "a b@c.com" }), NOW).errors.email);
  assert.ok(validate(good({ name: { $ne: 1 } }), NOW).errors.name);
  assert.ok(validate(good({ message: ["a"] }), NOW).errors.message);
  assert.ok(validate(good({ service: "I have something else in mind", otherService: "" }), NOW).errors.otherService);
  assert.ok(validate(good({ website: "a b.com" }), NOW).errors.website);
  // Emoji and Filipino names count by characters, not bytes.
  assert.equal(validate(good({ name: "José Peña-Dela Cruz" }), NOW).errors, undefined);
  assert.equal(validate(good({ message: "🍞🍞🍞🍞🍞🍞🍞🍞🍞🍞🍞🍞🍞🍞🍞 bakery" }), NOW).errors, undefined);
  // otherService is dropped unless the matching service is chosen.
  assert.equal(validate(good({ otherService: "ignored" }), NOW).value.otherService, "");
});

test("extra optional fields reach the email; a bad phone is refused", async () => {
  const { env, sent } = makeEnv();
  const extra = { role: "Others", roleOther: "Marketing agency", phone: "+63 917 123 4567", budget: "PHP 30,000 to 50,000", goals: "More bookings.\nA clear menu.", contactMethod: "Viber", location: "Quezon City", referral: "Instagram", service: "Branding" };
  const res = await call(req(good(extra)), env);
  assert.equal(res.status, 200);
  for (const v of ["+63 917 123 4567", "PHP 30,000 to 50,000", "More bookings.\nA clear menu.", "Viber", "Quezon City", "Instagram", "Service: Branding", "Role: Others (Marketing agency)"]) assert.ok(sent[0].text.includes(v), v);
  assert.ok(validate(good({ phone: "call me maybe" }), NOW).errors.phone);
  assert.ok(validate(good({ budget: "x".repeat(121) }), NOW).errors.budget);
  // Empty optional fields add no lines.
  const plain = buildEmail(validate(good(), NOW).value, env);
  assert.ok(!plain.text.includes("Role:") && !plain.text.includes("Goals:"));
});

test("empty or short message and empty service and business are accepted", async () => {
  for (const message of ["", "Hi", "  "]) {
    const { env, sent } = makeEnv();
    const res = await call(req(good({ message, service: "", business: "" })), env);
    assert.equal(res.status, 200, JSON.stringify(message));
    assert.equal(sent.length, 1);
    assert.ok(!sent[0].text.includes("Service:") && !sent[0].text.includes("Business:"));
  }
});

test("sample colour scheme and icon reach the email when chosen", async () => {
  const { env, sent } = makeEnv();
  await call(req(good({ colorScheme: "Teal and lime", icon: "Bread" })), env);
  assert.match(sent[0].text, /Sample colour scheme they chose: Teal and lime/);
  assert.match(sent[0].text, /Sample icon they chose: Bread/);
  assert.ok(validate(good({ icon: "x".repeat(121) }), NOW).errors.icon);
  const { env: e2, sent: s2 } = makeEnv();
  await call(req(good({ colorScheme: "", icon: "" })), e2);
  assert.ok(!s2[0].text.includes("Sample"));
});

test("tier names are accepted as the service", async () => {
  for (const service of ["Be Found", "Be Known", "Be Remembered"]) {
    const { env, sent } = makeEnv();
    const res = await call(req(good({ service })), env);
    assert.equal(res.status, 200, service);
    assert.ok(sent[0].text.includes(`Service: ${service}`));
  }
});

test("the short form works: only name, email, phone and role", async () => {
  const { env, sent } = makeEnv();
  const res = await call(req({ name: "Ana Reyes", email: "ana@example.ph", phone: "+63 917 000 1111", role: "Owner", startedAt: String(NOW - 20_000) }), env);
  assert.equal(res.status, 200);
  assert.match(sent[0].text, /Phone: \+63 917 000 1111/);
  assert.match(sent[0].text, /Role: Owner/);
  assert.ok(!sent[0].text.includes("Project details:") && !sent[0].text.includes("Service:"));
  assert.ok(validate({ name: "Ana", email: "ana@example.ph", role: "x".repeat(61) }, NOW).errors.role);
});

test("header injection: newlines in name and business never reach the subject", () => {
  const v = validate(good({ name: "Eve\r\nBcc: a@b.com", business: "Shop\nX-Spam: yes" }), NOW).value;
  const mail = buildEmail(v, makeEnv().env);
  assert.ok(!/[\r\n]/.test(mail.subject));
  assert.ok(!/[\r\n]/.test(mail.replyTo.name));
});

test("clean removes control characters and keeps newlines only in long text", () => {
  assert.equal(clean("a\u0000b\u0007c"), "abc");
  assert.equal(clean("  one\n two  "), "one two");
  assert.equal(clean("one\r\ntwo", true), "one\ntwo");
  assert.equal(clean(42), "");
});

test("botReason", () => {
  assert.equal(botReason({ startedAt: String(NOW - 10_000) }, NOW), "");
  assert.equal(botReason({ startedAt: String(NOW - 10_000), company_url: "x" }, NOW), "honeypot");
});

test("body over 16 KB is refused", async () => {
  const { env, sent } = makeEnv();
  const res = await call(req(good({ message: "z".repeat(LIMITS.bodyBytes) })), env);
  assert.equal(res.status, 413);
  assert.equal(sent.length, 0);
});

test("bad JSON, JSON array and unknown content type are refused", async () => {
  const { env } = makeEnv();
  assert.equal((await call(req(null, { raw: "{bad" }), env)).status, 415);
  assert.equal((await call(req(null, { raw: "[1,2]" }), env)).status, 415);
  assert.equal((await call(req(null, { raw: "hi", type: "text/plain" }), env)).status, 415);
});

test("GET is refused; OPTIONS preflight works only for allowed origins", async () => {
  const { env } = makeEnv();
  assert.equal((await call(req(null, { method: "GET" }), env)).status, 405);
  const ok = await call(req(null, { method: "OPTIONS" }), env);
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get("access-control-allow-origin"), ORIGIN);
  assert.equal((await call(req(null, { method: "OPTIONS", origin: "https://evil.example" }), env)).status, 403);
});

test("send failure gives 502 with the direct email address; nothing crashes", async () => {
  const { env } = makeEnv({ EMAIL: { send: async () => { const e = new Error("x"); e.code = "E_SENDER_NOT_VERIFIED"; throw e; } } });
  const res = await call(req(good()), env);
  assert.equal(res.status, 502);
  assert.match((await res.json()).error, /dex@dexite\.dev/);
});

test("missing email binding gives 503, not a crash", async () => {
  const { env } = makeEnv({ EMAIL: undefined });
  assert.equal((await call(req(good()), env)).status, 503);
});

test("Turnstile: skipped without a secret; enforced with one", async () => {
  assert.equal(await verifyTurnstile({}, "", null), "skipped");
  const env = { TURNSTILE_SECRET: "s", TURNSTILE_HOSTNAME: "dexite.dev" };
  const answer = (body, ok = true) => async () => new Response(JSON.stringify(body), { status: ok ? 200 : 500 });
  assert.equal(await verifyTurnstile(env, "", null, answer({ success: true })), "rejected");
  assert.equal(await verifyTurnstile(env, "t".repeat(3000), null, answer({ success: true })), "rejected");
  assert.equal(await verifyTurnstile(env, "tok", "1.2.3.4", answer({ success: true, hostname: "dexite.dev" })), "ok");
  assert.equal(await verifyTurnstile(env, "tok", null, answer({ success: true, hostname: "evil.example" })), "rejected");
  assert.equal(await verifyTurnstile(env, "tok", null, answer({ success: false })), "rejected");
  assert.equal(await verifyTurnstile(env, "tok", null, answer({}, false)), "unavailable");
  assert.equal(await verifyTurnstile(env, "tok", null, async () => { throw new Error("net"); }), "unavailable");
});

test("Turnstile rejected or unavailable: nothing sent", async () => {
  for (const [body, status] of [[{ success: false }, 400], [null, 503]]) {
    const { env, sent } = makeEnv({ TURNSTILE_SECRET: "s" });
    const fetchImpl = body ? async () => new Response(JSON.stringify(body)) : async () => { throw new Error("down"); };
    const res = await call(req(good({ turnstileToken: "tok" })), env, { fetch: fetchImpl });
    assert.equal(res.status, status);
    assert.equal(sent.length, 0);
  }
});

test("router: other paths 404, health shows what is set up", async () => {
  const { env } = makeEnv();
  assert.equal((await worker.fetch(new Request("https://dexite.dev/api/other"), env)).status, 404);
  const h = await (await worker.fetch(new Request("https://dexite.dev/api/inquiry/health"), env)).json();
  assert.deepEqual(h, { ok: true, email: true, turnstile: false, rateLimit: true });
});

test("logs never hold the form content", async () => {
  const lines = [];
  const orig = console.log;
  console.log = (s) => lines.push(String(s));
  try {
    const { env } = makeEnv();
    await call(req(good()), env);
    await call(req(good({ company_url: "x" })), env);
  } finally {
    console.log = orig;
  }
  const all = lines.join("\n");
  assert.ok(!all.includes("maria@example.ph") && !all.includes("Santos") && !all.includes("menu"));
});
