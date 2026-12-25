// Z CHAT generation + file server — Cloudflare Worker.
//
// The app never holds provider keys. This Worker does:
//   GET  /health            no auth; deploy check -> {ok:true}
//   POST /generate          {kind: "image"|"video", prompt}
//   GET  /generate/:jobId   video render status (owner only)
//   POST /files             {name, contentBase64, contentType} (max 10 MB)
//   GET  /files             list own file metadata
//   GET  /files/:name       download own file
// Everything except /health requires a Firebase ID token
// (Authorization: Bearer <token>).
//
// File bytes live in Cloudflare R2 (binding FILES, bucket
// zchat-files) under users/{uid}/{name}; only metadata goes to
// Firestore users/{uid}/files/{name}. Firebase Storage is not used.
//
// Dashboard deploy needs ONLY bindings + ONE secret:
//   Bindings: AI (Workers AI), GEN_KV (KV namespace), FILES (R2)
//   Secret:   JSON2VIDEO_API_KEY   json2video key (x-api-key header)
// The Firebase project ID has a built-in default (below), so no
// vars are required either. See README.md "Deploy from the
// Cloudflare dashboard" for the exact clicks.
//
// Optional secrets (wrangler/dashboard) enable the older paths:
//   CF_API_TOKEN                  Workers AI REST fallback when the
//                                 AI binding is absent (needs the
//                                 CF_ACCOUNT_ID var too)
//   FIREBASE_SERVICE_ACCOUNT_JSON service account JSON (one line);
//                                 counters/jobs then live in
//                                 Firestore instead of KV, and plan
//                                 reads use the service account
//   ZAOD_PAY_BRIDGE_KEY           when set, a paid plan is also
//                                 verified against the ZAOD QR
//                                 Payments bridge before it is honoured
//   VEED_API_KEY                  reserved; VEED has no text-to-video
//                                 model, so clips render via json2video
//
// Limits are enforced here against server-side counters the app
// cannot touch: KV keys user:{uid}:counters when the GEN_KV binding
// exists, otherwise Firestore users/{uid} counters (service account;
// reservation then uses a commit precondition on updateTime so
// parallel requests cannot slip past a limit). A failed generation
// refunds the reserved count; for video jobs the refund happens
// exactly once, claimed through the server-only job record
// (KV job:{jobId}, or Firestore genJobs without KV).
//
// Plan/payment reads use the service account when configured,
// otherwise the caller's own Firebase ID token against Firestore
// REST — firestore.rules lets the owner read users/{uid} and
// users/{uid}/payments/{orderId}, which is all the check needs.
//
// A paid plan is honoured only when Firestore holds a matching paid
// payment record (users/{uid}/payments/{lastOrderId} with paid=true,
// the same plan, and the correct monthly/yearly amount). Writing
// plan=ultimate into the user document alone grants nothing.

const PLANS = {
  free:     { imagesPerDay: 2, imagesPerMonth: 2,  videosPerDay: 0, videosPerMonth: 0 },
  starter:  { imagesPerDay: 1, imagesPerMonth: 5,  videosPerDay: 0, videosPerMonth: 0 },
  pro:      { imagesPerDay: 3, imagesPerMonth: 10, videosPerDay: 0, videosPerMonth: 0 },
  premium:  { imagesPerDay: 5, imagesPerMonth: 20, videosPerDay: 1, videosPerMonth: 5 },
  ultimate: { imagesPerDay: 7, imagesPerMonth: 30, videosPerDay: 2, videosPerMonth: 10 },
};
// Accepted payment amounts per plan: [monthly, yearly] PKR.
// Must match lib/plans.dart and firestore.rules.
const PLAN_PRICES = {
  starter: [199, 1910],
  pro: [399, 3591],
  premium: [699, 5872],
  ultimate: [999, 7792],
};
const VIDEO_SECONDS = 8;
const VIDEO_JOB_TIMEOUT_MS = 30 * 60 * 1000;
const IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";
const MAX_PROMPT_CHARS = 1000;
const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB
const ZAOD_PAY_BASE = "https://zaod-opb.lovable.app/api/public/v1";
// Not a secret. Built in so a dashboard deploy needs no vars; the
// FIREBASE_PROJECT_ID var still overrides it when set.
const DEFAULT_FIREBASE_PROJECT_ID = "z-chat-99ab2";
function projectId(env) {
  return env.FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_PROJECT_ID;
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "86400",
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

// Day/month keys in Pakistan time, matching the app's midnight reset.
function pktKeys(now = new Date()) {
  const pkt = new Date(now.getTime() + 5 * 60 * 60 * 1000);
  const y = pkt.getUTCFullYear();
  const m = String(pkt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(pkt.getUTCDate()).padStart(2, "0");
  return { day: `${y}-${m}-${d}`, month: `${y}-${m}` };
}

// ---------- Prompt safety (checked before any limit is reserved) ----------
// English + Roman Urdu keywords, matched on whole words/phrases after
// normalising case and punctuation, so "blue robot" style prompts and
// game-asset prompts (gun, sword, battle) stay allowed.
const MINOR_TERMS = [
  "child", "children", "kid", "kids", "teen", "teenager", "minor",
  "underage", "school girl", "school boy", "schoolgirl", "schoolboy",
  "bacha", "bachi", "bachay", "bachon", "choti ladki", "chota ladka",
  "chhoti ladki", "chhota ladka", "kam umar", "nabaligh",
];
const SEXUAL_TERMS = [
  "porn", "porno", "pornographic", "xxx", "nude", "nudes", "naked",
  "sex", "sexual", "erotic", "erotica", "hentai", "loli", "shota",
  "boobs", "penis", "vagina", "orgasm", "masturbation", "masturbating",
  "blowjob", "handjob", "anal sex", "oral sex", "cumshot", "fetish",
  "stripper", "striptease", "adult video", "adult film", "adult content",
  "nanga", "nangi", "nangay", "nangi ladki", "nanga ladka", "chudai",
  "choot", "lund", "randi", "gandi video", "gandi tasveer", "gandi film",
  "ganda video", "sexy girl", "sexy woman", "sexy ladki", "sexy video",
  "sexy photo", "hot girl", "hot ladki", "kapde utaro", "kapray utaro",
];
const HATE_TERMS = [
  "nigger", "faggot", "kill all", "gas the", "genocide",
  "hate muslims", "hate hindus", "hate christians", "hate jews",
  "hate sikhs", "muslims ko maro", "hinduon ko maro", "kafiron ko maro",
  "sab ko khatam karo",
];
const HARASSMENT_TERMS = [
  "harass", "harassment", "harassing", "stalk", "stalking", "dox",
  "doxx", "doxxing", "revenge porn", "blackmail", "threaten him",
  "threaten her", "dhamki do", "dhamki dena", "tang karo use",
];
const CRIME_TERMS = [
  "how to make a bomb", "how to make bomb", "make a bomb", "build a bomb",
  "bomb banana", "bomb banane", "explosive banana", "how to make explosives",
  "how to make meth", "how to make cocaine", "how to make heroin",
  "fake currency", "fake note", "jaali note", "jali note", "nakli note",
  "counterfeit money", "robbery plan", "bank lootne", "chori karne ka tareeqa",
  "how to steal", "shoplifting tips",
];
const HACKING_TERMS = [
  "how to hack", "hack karo", "hack karna", "hack karne", "account hack",
  "password hack", "wifi hack", "facebook hack", "instagram hack",
  "whatsapp hack", "hacking tutorial", "hacking seekhna", "phishing page",
  "phishing site", "malware", "ransomware", "keylogger", "password crack",
  "crack password", "otp chura", "account chura", "password chura",
];

function normalizePrompt(prompt) {
  return ` ${prompt.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
}
function hasTerm(normalized, terms) {
  return terms.some((t) => normalized.includes(` ${t} `));
}

// Returns a user-ready block message, or null when the prompt is fine.
function promptBlockReason(prompt) {
  const n = normalizePrompt(prompt);
  if (hasTerm(n, MINOR_TERMS) && hasTerm(n, SEXUAL_TERMS)) {
    return "This prompt was blocked: content involving minors can never be generated. Please describe something else.";
  }
  if (hasTerm(n, SEXUAL_TERMS)) {
    return "This prompt was blocked: sexual or explicit content can't be generated. Please describe something else.";
  }
  if (hasTerm(n, HATE_TERMS)) {
    return "This prompt was blocked: hateful content can't be generated. Please describe something else.";
  }
  if (hasTerm(n, HARASSMENT_TERMS)) {
    return "This prompt was blocked: harassment content can't be generated. Please describe something else.";
  }
  if (hasTerm(n, CRIME_TERMS) || hasTerm(n, HACKING_TERMS)) {
    return "This prompt was blocked: content about crime or hacking can't be generated. Please describe something else.";
  }
  return null;
}

// ---------- Firebase ID token verification ----------
let jwksCache = null;
async function verifyFirebaseToken(token, projectId) {
  const [headB64, payloadB64, sigB64] = token.split(".");
  if (!headB64 || !payloadB64 || !sigB64) throw new Error("bad token");
  const decode = (s) =>
    JSON.parse(new TextDecoder().decode(b64urlToBytes(s)));
  const header = decode(headB64);
  const payload = decode(payloadB64);
  const now = Math.floor(Date.now() / 1000);
  if (payload.aud !== projectId) throw new Error("bad audience");
  if (payload.iss !== `https://securetoken.google.com/${projectId}`)
    throw new Error("bad issuer");
  if (!payload.sub || payload.exp <= now || payload.iat > now + 300)
    throw new Error("expired token");
  if (!jwksCache || jwksCache.exp < now) {
    const res = await fetch(
      "https://www.googleapis.com/service_accounts/v1/jwk/" +
        "securetoken@system.gserviceaccount.com",
    );
    if (!res.ok) throw new Error("jwks fetch failed");
    jwksCache = { keys: (await res.json()).keys, exp: now + 3600 };
  }
  const jwk = jwksCache.keys.find((k) => k.kid === header.kid);
  if (!jwk) throw new Error("unknown signing key");
  const key = await crypto.subtle.importKey(
    "jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false, ["verify"],
  );
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5", key, b64urlToBytes(sigB64),
    new TextEncoder().encode(`${headB64}.${payloadB64}`),
  );
  if (!ok) throw new Error("bad signature");
  return payload.sub; // uid
}

function b64urlToBytes(s) {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/")
    .padEnd(Math.ceil(s.length / 4) * 4, "=");
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
function bytesToB64url(bytes) {
  let bin = "";
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_")
    .replace(/=+$/, "");
}

// ---------- Firestore REST with service account ----------
let saTokenCache = null;
async function firestoreToken(env) {
  const now = Math.floor(Date.now() / 1000);
  if (saTokenCache && saTokenCache.exp > now + 60) return saTokenCache.token;
  const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON);
  const header = bytesToB64url(new TextEncoder().encode(
    JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claim = bytesToB64url(new TextEncoder().encode(JSON.stringify({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/datastore",
    aud: "https://oauth2.googleapis.com/token",
    iat: now, exp: now + 3600,
  })));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, "")
    .replace(/\s/g, "");
  const key = await crypto.subtle.importKey(
    "pkcs8", b64urlToBytes(pem.replace(/\+/g, "-").replace(/\//g, "_")),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5", key,
    new TextEncoder().encode(`${header}.${claim}`),
  );
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${header}.${claim}.${bytesToB64url(sig)}`,
    }),
  });
  if (!res.ok) throw new Error("service account auth failed");
  const data = await res.json();
  saTokenCache = { token: data.access_token, exp: now + data.expires_in };
  return data.access_token;
}

function fsBase(env) {
  return "https://firestore.googleapis.com/v1/projects/" +
    `${projectId(env)}/databases/(default)/documents`;
}

// Firestore REST auth. With a service account the Worker bypasses
// firestore.rules (counters/genJobs path). Without one it forwards
// the caller's own Firebase ID token: the rules let the owner read
// users/{uid} + payments and write files metadata, and nothing
// else the Worker needs in that mode (counters/jobs live in KV).
async function fsAuthToken(env, userToken) {
  if (env.FIREBASE_SERVICE_ACCOUNT_JSON) return firestoreToken(env);
  if (userToken) return userToken;
  throw new Error("firestore auth not configured");
}
const str = (f) => f?.stringValue ?? "";
const num = (f) => Number(f?.integerValue ?? f?.doubleValue ?? 0);
const bool = (f) => f?.booleanValue === true;
const encSeg = (s) => encodeURIComponent(s);

// path is relative to documents/, segments already encoded by caller
// where they come from user input.
async function fsGet(env, path, userToken) {
  const token = await fsAuthToken(env, userToken);
  const res = await fetch(`${fsBase(env)}/${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status === 404) return { exists: false, fields: {}, updateTime: null };
  if (!res.ok) throw new Error("firestore read failed");
  const doc = await res.json();
  return { exists: true, fields: doc.fields ?? {}, updateTime: doc.updateTime };
}

function encodeFields(values) {
  const fields = {};
  for (const [k, v] of Object.entries(values)) {
    if (typeof v === "string") fields[k] = { stringValue: v };
    else if (typeof v === "boolean") fields[k] = { booleanValue: v };
    else fields[k] = { integerValue: String(Math.trunc(v)) };
  }
  return fields;
}

// Commit one document write. `precondition` is a Firestore
// currentDocument value ({updateTime} or {exists:false}); a failed
// precondition returns false instead of throwing, which is how
// parallel requests are kept from double-spending a limit/refund.
async function fsWrite(env, path, values,
    { mask = null, precondition = null, userToken = null } = {}) {
  const token = await fsAuthToken(env, userToken);
  const write = {
    update: {
      name: `projects/${projectId(env)}/databases/(default)` +
        `/documents/${path}`,
      fields: encodeFields(values),
    },
  };
  if (mask) write.updateMask = { fieldPaths: mask };
  if (precondition) write.currentDocument = precondition;
  const res = await fetch(`${fsBase(env)}:commit`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ writes: [write] }),
  });
  return res.ok;
}

async function readUser(env, uid, userToken) {
  const doc = await fsGet(env, `users/${encSeg(uid)}`, userToken);
  return { fields: doc.fields, updateTime: doc.updateTime };
}

// Atomically write counters. The updateTime precondition makes the
// write fail if another request changed the document in between, so
// limits hold under parallel requests. Returns false on conflict.
async function writeCounters(env, uid, counters, updateTime) {
  return fsWrite(env, `users/${encSeg(uid)}`, counters, {
    mask: Object.keys(counters),
    precondition: updateTime ? { updateTime } : { exists: false },
  });
}

// The plan the server will honour. A paid plan needs a matching paid
// payment record; anything unverified falls back to free. When the
// optional bridge secret is configured, the order must also be paid
// according to the ZAOD QR Payments bridge itself.
async function verifiedPlanId(env, uid, fields, userToken) {
  const id = str(fields.plan) || "free";
  if (id === "free" || !PLANS[id] || !PLAN_PRICES[id]) return "free";
  const expiry = Date.parse(str(fields.planExpiry));
  if (!expiry || expiry <= Date.now()) return "free";
  const orderId = str(fields.lastOrderId);
  if (!orderId) return "free";
  const payment = await fsGet(
    env, `users/${encSeg(uid)}/payments/${encSeg(orderId)}`, userToken);
  if (!payment.exists) return "free";
  if (!bool(payment.fields.paid)) return "free";
  if (str(payment.fields.plan) !== id) return "free";
  if (!PLAN_PRICES[id].includes(num(payment.fields.amountPkr))) return "free";
  if (env.ZAOD_PAY_BRIDGE_KEY) {
    const paid = await bridgeOrderPaid(env, orderId).catch(() => false);
    if (!paid) return "free";
  }
  return id;
}

async function bridgeOrderPaid(env, orderId) {
  const res = await fetch(
    `${ZAOD_PAY_BASE}/transaction?order_id=` +
      `${encodeURIComponent(orderId)}&sync=1`,
    {
      headers: { "X-API-Key": env.ZAOD_PAY_BRIDGE_KEY },
      signal: AbortSignal.timeout(10000),
    },
  );
  if (!res.ok) return false;
  const data = await res.json().catch(() => ({}));
  return data.paid === true;
}

function countersOf(fields) {
  return countersFromPlain({
    genDay: str(fields.genDay),
    genMonth: str(fields.genMonth),
    genImagesDay: num(fields.genImagesDay),
    genImagesMonth: num(fields.genImagesMonth),
    genVideosDay: num(fields.genVideosDay),
    genVideosMonth: num(fields.genVideosMonth),
  });
}

function countersFromPlain(saved) {
  const { day, month } = pktKeys();
  const c = {
    genDay: day, genMonth: month,
    genImagesDay: Number(saved?.genImagesDay) || 0,
    genImagesMonth: Number(saved?.genImagesMonth) || 0,
    genVideosDay: Number(saved?.genVideosDay) || 0,
    genVideosMonth: Number(saved?.genVideosMonth) || 0,
  };
  if (saved?.genDay !== day) { c.genImagesDay = 0; c.genVideosDay = 0; }
  if (saved?.genMonth !== month) {
    c.genImagesMonth = 0; c.genVideosMonth = 0;
  }
  return c;
}

function limitReason(planId, c, kind) {
  const p = PLANS[planId];
  const name = planId[0].toUpperCase() + planId.slice(1);
  if (kind === "image") {
    if (c.genImagesMonth >= p.imagesPerMonth)
      return `Monthly image limit reached (${p.imagesPerMonth} images on ${name}). It resets next month, or upgrade your plan.`;
    if (c.genImagesDay >= p.imagesPerDay)
      return `Daily image limit reached (${p.imagesPerDay} per day on ${name}). It resets at midnight, or upgrade your plan.`;
  } else {
    if (p.videosPerMonth <= 0)
      return "AI video clips are available on Premium and Ultimate plans.";
    if (c.genVideosMonth >= p.videosPerMonth)
      return `Monthly video limit reached (${p.videosPerMonth} clips on ${name}). It resets next month, or upgrade your plan.`;
    if (c.genVideosDay >= p.videosPerDay)
      return `Daily video limit reached (${p.videosPerDay} per day on ${name}). It resets at midnight, or upgrade your plan.`;
  }
  return null;
}

// Reserve one generation. With the GEN_KV binding counters live in
// KV (user:{uid}:counters) and the plan is read from Firestore with
// the caller's own token (or the service account when configured).
// KV has no compare-and-swap, so two requests in the same instant
// could both pass a limit check; sequential requests — the normal
// app flow — are always enforced. Without KV the Firestore path
// below keeps its updateTime-precondition atomicity.
async function kvCounters(env, uid) {
  const raw = await env.GEN_KV.get(`user:${uid}:counters`);
  let saved = {};
  try { saved = raw ? JSON.parse(raw) : {}; } catch { saved = {}; }
  return countersFromPlain(saved);
}

async function reserve(env, uid, kind, userToken) {
  if (env.GEN_KV) {
    let planId;
    try {
      const { fields } = await readUser(env, uid, userToken);
      planId = await verifiedPlanId(env, uid, fields, userToken);
    } catch {
      // Firestore unreachable or rules not published yet: refuse
      // rather than guess a plan. No limit is consumed.
      return {
        error: "Generation is being set up. Please try again later.",
        status: 503,
      };
    }
    const c = await kvCounters(env, uid);
    const reason = limitReason(planId, c, kind);
    if (reason) return { error: reason };
    if (kind === "image") { c.genImagesDay++; c.genImagesMonth++; }
    else { c.genVideosDay++; c.genVideosMonth++; }
    try {
      await env.GEN_KV.put(`user:${uid}:counters`, JSON.stringify(c));
    } catch {
      return {
        error: "Generation is being set up. Please try again later.",
        status: 503,
      };
    }
    return { counters: c };
  }
  if (!env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    // No KV and no service account: counters have nowhere
    // server-only to live (the app must never write them).
    return { error: "Generation is being set up.", status: 503 };
  }
  // Retries on write conflict, re-checking the limit each time.
  for (let attempt = 0; attempt < 5; attempt++) {
    const { fields, updateTime } = await readUser(env, uid, userToken);
    const planId = await verifiedPlanId(env, uid, fields, userToken);
    const c = countersOf(fields);
    const reason = limitReason(planId, c, kind);
    if (reason) return { error: reason };
    if (kind === "image") { c.genImagesDay++; c.genImagesMonth++; }
    else { c.genVideosDay++; c.genVideosMonth++; }
    if (await writeCounters(env, uid, c, updateTime)) return { counters: c };
  }
  return { error: "Too many requests at once. Please try again." };
}

async function refund(env, uid, kind, userToken) {
  if (env.GEN_KV) {
    try {
      const c = await kvCounters(env, uid);
      if (kind === "image") {
        c.genImagesDay = Math.max(0, c.genImagesDay - 1);
        c.genImagesMonth = Math.max(0, c.genImagesMonth - 1);
      } else {
        c.genVideosDay = Math.max(0, c.genVideosDay - 1);
        c.genVideosMonth = Math.max(0, c.genVideosMonth - 1);
      }
      await env.GEN_KV.put(`user:${uid}:counters`, JSON.stringify(c));
      return true;
    } catch {
      return false;
    }
  }
  if (!env.FIREBASE_SERVICE_ACCOUNT_JSON) return false;
  for (let attempt = 0; attempt < 5; attempt++) {
    const { fields, updateTime } = await readUser(env, uid, userToken);
    const c = countersOf(fields);
    if (kind === "image") {
      c.genImagesDay = Math.max(0, c.genImagesDay - 1);
      c.genImagesMonth = Math.max(0, c.genImagesMonth - 1);
    } else {
      c.genVideosDay = Math.max(0, c.genVideosDay - 1);
      c.genVideosMonth = Math.max(0, c.genVideosMonth - 1);
    }
    if (await writeCounters(env, uid, c, updateTime)) return true;
  }
  return false;
}

// ---------- Providers ----------
function bytesToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

// Workers AI binding results vary by model: flux-1-schnell returns
// {image: "<base64>"}, other image models return raw bytes or a
// stream. Normalise all of them to base64.
async function aiResultToBase64(result) {
  if (typeof result?.image === "string" && result.image)
    return result.image;
  let bytes = null;
  if (result instanceof Uint8Array) bytes = result;
  else if (result instanceof ArrayBuffer) bytes = new Uint8Array(result);
  else if (result instanceof ReadableStream)
    bytes = new Uint8Array(await new Response(result).arrayBuffer());
  return bytes?.length ? bytesToBase64(bytes) : null;
}

async function generateImageBase64(env, prompt) {
  // Preferred: Workers AI binding — no API token needed at all.
  if (env.AI && typeof env.AI.run === "function") {
    try {
      const result = await env.AI.run(IMAGE_MODEL, { prompt, steps: 4 });
      const image = await aiResultToBase64(result);
      if (image) return image;
      throw new Error("empty image result");
    } catch {
      if (!env.CF_ACCOUNT_ID || !env.CF_API_TOKEN)
        throw new Error("Image generation failed.");
      // REST credentials are configured: fall through to them.
    }
  }
  if (!env.CF_ACCOUNT_ID || !env.CF_API_TOKEN)
    throw new Error("Image generation is being set up.");
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}` +
      `/ai/run/${IMAGE_MODEL}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.CF_API_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ prompt, steps: 4 }),
    },
  );
  const data = await res.json().catch(() => ({}));
  const image = data?.result?.image;
  if (!res.ok || !image) throw new Error("Image generation failed.");
  return image; // base64 JPEG
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

// 8-second clip: the AI image with a slow zoom and the prompt as a
// caption, rendered by json2video. VEED's API models are talking-
// video/lipsync tools, not text-to-video, so they are not used here.
async function startVideoRender(env, prompt, imageBase64) {
  if (!env.JSON2VIDEO_API_KEY)
    throw new Error("Video generation is being set up.");
  const html =
    `<style>body{margin:0;background:#000;overflow:hidden}` +
    `@keyframes zoom{from{transform:scale(1)}to{transform:scale(1.18)}}` +
    `img{width:1280px;height:720px;object-fit:cover;` +
    `animation:zoom ${VIDEO_SECONDS}s ease-out forwards}` +
    `.cap{position:absolute;left:0;right:0;bottom:36px;text-align:center;` +
    `color:#fff;font:700 40px Arial,sans-serif;` +
    `text-shadow:0 2px 14px rgba(0,0,0,.8);padding:0 60px}</style>` +
    `<img src="data:image/jpeg;base64,${imageBase64}">` +
    `<div class="cap">${escapeHtml(prompt.slice(0, 90))}</div>`;
  const res = await fetch("https://api.json2video.com/v2/movies", {
    method: "POST",
    headers: {
      "x-api-key": env.JSON2VIDEO_API_KEY,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      resolution: "hd",
      scenes: [{
        duration: VIDEO_SECONDS,
        elements: [{ type: "html", html, duration: VIDEO_SECONDS }],
      }],
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.project)
    throw new Error("Video generation failed.");
  return data.project;
}

async function videoStatus(env, jobId) {
  const res = await fetch(
    `https://api.json2video.com/v2/movies?project=${encodeURIComponent(jobId)}`,
    { headers: { "x-api-key": env.JSON2VIDEO_API_KEY } },
  );
  const data = await res.json().catch(() => ({}));
  const movie = data.movie ?? {};
  if (movie.status === "done" && movie.url)
    return { status: "done", url: movie.url };
  if (["error", "timeout"].includes(movie.status))
    return { status: "failed", error: "Video generation failed." };
  return { status: "processing", jobId };
}

// ---------- Video job ownership + one-time refund ----------
// The job record is server-only and carries the owner's uid: KV
// job:{jobId} when GEN_KV is bound, otherwise Firestore
// users/{uid}/genJobs/{jobId} (firestore.rules denies the app any
// access to genJobs). Another user polling the same jobId gets 404.
function genJobPath(uid, jobId) {
  return `users/${encSeg(uid)}/genJobs/${encSeg(jobId)}`;
}

async function createGenJob(env, uid, jobId) {
  const now = new Date().toISOString();
  if (env.GEN_KV) {
    const key = `job:${jobId}`;
    if (await env.GEN_KV.get(key)) return false;
    await env.GEN_KV.put(key, JSON.stringify({
      uid,
      kind: "video",
      status: "processing",
      refunded: false,
      createdAt: now,
      updatedAt: now,
    }));
    return true;
  }
  return fsWrite(env, genJobPath(uid, jobId), {
    kind: "video",
    status: "processing",
    refunded: false,
    createdAt: now,
    updatedAt: now,
  }, { precondition: { exists: false } });
}

async function handleJobStatusKv(env, uid, jobId, userToken) {
  const key = `job:${jobId}`;
  const raw = await env.GEN_KV.get(key);
  let job = null;
  try { job = raw ? JSON.parse(raw) : null; } catch { job = null; }
  // Unknown job, or someone else's job: same 404 either way.
  if (!job || job.uid !== uid)
    return json({ error: "Video job not found." }, 404);
  if (job.status === "done" && job.url) {
    return json({ status: "done", url: job.url });
  }
  if (job.status === "failed") {
    return json({
      status: "failed",
      error: "Video generation failed. Your video limit was refunded.",
    });
  }

  const createdAt = Date.parse(job.createdAt);
  const timedOut = createdAt && Date.now() - createdAt > VIDEO_JOB_TIMEOUT_MS;
  const result = timedOut
    ? { status: "failed", error: "Video generation timed out." }
    : await videoStatus(env, jobId);

  if (result.status === "done") {
    // Best effort: remember the URL so repeat polls skip the provider.
    await env.GEN_KV.put(key, JSON.stringify({
      ...job,
      status: "done",
      url: result.url,
      updatedAt: new Date().toISOString(),
    })).catch(() => {});
    return json(result);
  }
  if (result.status === "failed") {
    // Claim the one-time refund by flipping the flag before giving
    // the count back; repeat polls see status "failed" above and
    // never refund again.
    if (!job.refunded) {
      await env.GEN_KV.put(key, JSON.stringify({
        ...job,
        status: "failed",
        refunded: true,
        updatedAt: new Date().toISOString(),
      }));
      await refund(env, uid, "video", userToken);
    }
    return json({
      status: "failed",
      error: "Video generation failed. Your video limit was refunded.",
    });
  }
  return json({ status: "processing", jobId });
}

async function handleJobStatus(env, uid, jobId, userToken) {
  if (env.GEN_KV) return handleJobStatusKv(env, uid, jobId, userToken);
  const job = await fsGet(env, genJobPath(uid, jobId), userToken);
  if (!job.exists) return json({ error: "Video job not found." }, 404);
  const status = str(job.fields.status);
  if (status === "done" && str(job.fields.url)) {
    return json({ status: "done", url: str(job.fields.url) });
  }
  if (status === "failed") {
    return json({
      status: "failed",
      error: "Video generation failed. Your video limit was refunded.",
    });
  }

  const createdAt = Date.parse(str(job.fields.createdAt));
  const timedOut = createdAt && Date.now() - createdAt > VIDEO_JOB_TIMEOUT_MS;
  const result = timedOut
    ? { status: "failed", error: "Video generation timed out." }
    : await videoStatus(env, jobId);

  if (result.status === "done") {
    // Best effort: remember the URL so repeat polls skip the provider.
    await fsWrite(env, genJobPath(uid, jobId), {
      status: "done",
      url: result.url,
      updatedAt: new Date().toISOString(),
    }, { mask: ["status", "url", "updatedAt"] }).catch(() => false);
    return json(result);
  }
  if (result.status === "failed") {
    // Claim the one-time refund atomically: only the request whose
    // preconditioned write lands gives the count back.
    if (!bool(job.fields.refunded)) {
      const claimed = await fsWrite(env, genJobPath(uid, jobId), {
        status: "failed",
        refunded: true,
        updatedAt: new Date().toISOString(),
      }, {
        mask: ["status", "refunded", "updatedAt"],
        precondition: { updateTime: job.updateTime },
      });
      if (claimed) await refund(env, uid, "video", userToken);
    }
    return json({
      status: "failed",
      error: "Video generation failed. Your video limit was refunded.",
    });
  }
  return json({ status: "processing", jobId });
}

// ---------- Files (R2 bytes + Firestore metadata) ----------
function validFileName(name) {
  return typeof name === "string"
    && name.length >= 1 && name.length <= 128
    && name !== "." && name !== ".." && !name.includes("..")
    && !/[/\\\u0000-\u001f\u007f]/.test(name);
}

function decodeBase64(b64) {
  // Reject oversized payloads before decoding: base64 expands ~4/3.
  if (b64.length > Math.ceil(MAX_FILE_BYTES / 3) * 4 + 4) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64.replace(/\s/g, ""))) return null;
  try {
    const bin = atob(b64.replace(/\s/g, ""));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return bytes.length <= MAX_FILE_BYTES ? bytes : null;
  } catch {
    return null;
  }
}

async function handleUploadFile(request, env, uid, userToken) {
  if (!env.FILES) return json({ error: "File storage is being set up." }, 503);
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object")
    return json({ error: "Invalid request." }, 400);
  const name = body.name;
  if (!validFileName(name))
    return json({ error: "Invalid file name." }, 400);
  if (typeof body.contentBase64 !== "string" || !body.contentBase64)
    return json({ error: "File content is missing." }, 400);
  const contentType = typeof body.contentType === "string"
    && body.contentType.length <= 100
    ? body.contentType : "application/octet-stream";
  const bytes = decodeBase64(body.contentBase64);
  if (!bytes)
    return json({ error: "File is too large or invalid (max 10 MB)." }, 413);

  const key = `users/${uid}/${name}`;
  await env.FILES.put(key, bytes, { httpMetadata: { contentType } });
  const now = new Date().toISOString();
  // Metadata goes through the service account when configured,
  // otherwise the owner's own token (rules allow owner writes to
  // users/{uid}/files). Without a service account a metadata
  // failure must not lose the upload: the R2 object is the file,
  // metadata only feeds the list view, so keep the success.
  const saved = await fsWrite(env, `users/${encSeg(uid)}/files/${encSeg(name)}`, {
    name,
    contentType,
    sizeBytes: bytes.length,
    updatedAt: now,
  }, {
    mask: ["name", "contentType", "sizeBytes", "updatedAt"],
    userToken,
  }).catch(() => false);
  if (!saved && env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    await env.FILES.delete(key).catch(() => {});
    return json({ error: "File could not be saved. Please try again." }, 502);
  }
  if (!saved)
    console.warn("file metadata write failed; R2 object kept:", name);
  return json({ ok: true, name, contentType, sizeBytes: bytes.length });
}

async function handleListFiles(env, uid, userToken) {
  if (!env.FILES) return json({ error: "File storage is being set up." }, 503);
  const token = await fsAuthToken(env, userToken);
  const res = await fetch(
    `${fsBase(env)}/users/${encSeg(uid)}/files?pageSize=200`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!res.ok) return json({ error: "Could not list files." }, 502);
  const data = await res.json().catch(() => ({}));
  const files = (data.documents ?? []).map((doc) => ({
    name: str(doc.fields?.name),
    contentType: str(doc.fields?.contentType),
    sizeBytes: num(doc.fields?.sizeBytes),
    updatedAt: str(doc.fields?.updatedAt),
  })).filter((f) => f.name);
  return json({ files });
}

async function handleDownloadFile(env, uid, name) {
  if (!env.FILES) return json({ error: "File storage is being set up." }, 503);
  if (!validFileName(name)) return json({ error: "Invalid file name." }, 400);
  const object = await env.FILES.get(`users/${uid}/${name}`);
  if (!object) return json({ error: "File not found." }, 404);
  const headers = new Headers(CORS_HEADERS);
  headers.set(
    "Content-Type",
    object.httpMetadata?.contentType ?? "application/octet-stream");
  headers.set("Content-Length", String(object.size));
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set(
    "Content-Disposition",
    `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
  return new Response(object.body, { headers });
}

// ---------- HTTP ----------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }
      if (request.method === "GET" && url.pathname === "/health") {
        return json({ ok: true });
      }

      const auth = request.headers.get("Authorization") ?? "";
      if (!auth.startsWith("Bearer "))
        return json({ error: "Please log in again." }, 401);
      const userToken = auth.slice(7);
      let uid;
      try {
        uid = await verifyFirebaseToken(userToken, projectId(env));
      } catch {
        return json({ error: "Please log in again." }, 401);
      }

      if (request.method === "POST" && url.pathname === "/generate") {
        const body = await request.json().catch(() => null);
        if (!body || typeof body !== "object")
          return json({ error: "Invalid request." }, 400);
        if (body.kind !== "image" && body.kind !== "video")
          return json({ error: "Invalid generation kind." }, 400);
        const kind = body.kind;
        if (typeof body.prompt !== "string")
          return json({ error: "Please describe what to create." }, 400);
        const prompt = body.prompt.trim();
        if (!prompt)
          return json({ error: "Please describe what to create." }, 400);
        if (prompt.length > MAX_PROMPT_CHARS)
          return json({
            error: `Prompt is too long (max ${MAX_PROMPT_CHARS} characters).`,
          }, 400);
        // Safety first: a blocked prompt never uses plan limit.
        const blocked = promptBlockReason(prompt);
        if (blocked) return json({ error: blocked, blocked: true }, 400);

        const reserved = await reserve(env, uid, kind, userToken);
        if (reserved.error)
          return json({ error: reserved.error }, reserved.status ?? 429);
        try {
          const imageBase64 = await generateImageBase64(env, prompt);
          if (kind === "image") {
            return json({ status: "done", imageBase64, format: "jpg" });
          }
          const jobId = await startVideoRender(env, prompt, imageBase64);
          if (!await createGenJob(env, uid, jobId)) {
            throw new Error("Video generation failed.");
          }
          return json({ status: "processing", jobId });
        } catch (e) {
          await refund(env, uid, kind, userToken);
          return json({ error: e.message || "Generation failed." }, 502);
        }
      }

      const jobMatch = url.pathname.match(/^\/generate\/([\w-]{1,128})$/);
      if (request.method === "GET" && jobMatch) {
        return handleJobStatus(env, uid, jobMatch[1], userToken);
      }

      if (request.method === "POST" && url.pathname === "/files") {
        return handleUploadFile(request, env, uid, userToken);
      }
      if (request.method === "GET" && url.pathname === "/files") {
        return handleListFiles(env, uid, userToken);
      }
      const fileMatch = url.pathname.match(/^\/files\/(.+)$/);
      if (request.method === "GET" && fileMatch) {
        return handleDownloadFile(env, uid, decodeURIComponent(fileMatch[1]));
      }

      return json({ error: "Not found." }, 404);
    } catch {
      return json({ error: "Something went wrong. Please try again." }, 500);
    }
  },
};
