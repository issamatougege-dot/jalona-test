// Jalona : serveur de préparation des leçons pour la version web publique.
// Secret Cloudflare : ANTHROPIC_API_KEY
// Liaison KV : LIMITS (espace jalona_limites)
// Variables facultatives :
//   ALLOWED_ORIGIN, MODEL, MAX_TOKENS (6000)
//   FREE_LIMIT (5), PERIOD_DAYS (5), EXEMPT_IPS          -> version gratuite (payée par l'éditrice)
//   LICENCE_PUBKEY  (clé publique des codes MC-, format JWK) -> abonnements
//   SUB_BUDGET_USD (2.5)  budget d'IA inclus par abonné et par période de 30 jours
//   SUB_DAILY (15)        demandes par jour et par abonné
//   SUB_DEVICES (2)       appareils par code
//   PRICE_IN (2), PRICE_OUT (10)  prix du modèle en $ par million de jetons
//   CACHE_DAYS (30)       durée de conservation des fiches partagées
// IA de secours (liaison Workers AI nommée AI) : FALLBACK ("off" pour couper), FALLBACK_MODEL,
//   FALLBACK_DAILY (10 par appareil ou abonné et par jour), FALLBACK_MAX_TOKENS (4000)
const API = "https://api.anthropic.com/v1/messages";
const SYSTEM = "Tu prépares du contenu scolaire pour une application de révision destinée à des collégiens. Réponds UNIQUEMENT avec du JSON valide, sans texte autour ni balises de code.";
const hits = new Map(); // repli si KV absent (par instance)
const DAY = 864e5;

function cors(origin, allowed) {
  return {
    "Access-Control-Allow-Origin": origin === allowed ? origin : allowed,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
  };
}
const json = (obj, status, h) => new Response(JSON.stringify(obj), { status, headers: { ...h, "Content-Type": "application/json; charset=utf-8" } });
const num = (v, d) => { const n = parseFloat(v); return Number.isFinite(n) ? n : d; };

const b64uDec = (s) => { s = String(s).replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "="; return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); };
async function sha256Hex(str) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Code d'abonnement : MC-<données base64url>.<signature base64url>
// données = {"i":identifiant,"n":nom,"p":"m"|"s","e":"AAAA-MM-JJ"} signées avec ECDSA P-256 (SHA-256)
let keyCache = null;
async function verifyCode(code, env) {
  if (!code || !env.LICENCE_PUBKEY) return null;
  const m = /^MC-([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(String(code).trim());
  if (!m) return { error: "code_invalid" };
  try {
    if (!keyCache || keyCache.raw !== env.LICENCE_PUBKEY) {
      const jwk = JSON.parse(env.LICENCE_PUBKEY);
      keyCache = { raw: env.LICENCE_PUBKEY, key: await crypto.subtle.importKey("jwk", { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]) };
    }
    const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, keyCache.key, b64uDec(m[2]), new TextEncoder().encode(m[1]));
    if (!ok) return { error: "code_invalid" };
    const p = JSON.parse(new TextDecoder().decode(b64uDec(m[1])));
    if (!p.i || (!p.e && !p.d)) return { error: "code_invalid" };
    const base = { id: String(p.i), name: String(p.n || ""), plan: p.p === "s" ? "s" : "m" };
    if (p.d) {
      // Code de stock (Chariow) : la durée démarre à la première utilisation.
      const days = Math.min(400, Math.max(1, parseInt(p.d, 10) || 0));
      const akey = "a:" + base.id;
      let a = await kvGet(env, akey);
      if (!a || !a.start) { a = { start: Date.now() }; await kvPut(env, akey, a, days * 86400 + 40 * 86400); }
      const endMs = a.start + days * DAY;
      const expires = new Date(endMs).toISOString().slice(0, 10);
      if (!(endMs > Date.now())) return { error: "code_expired", expires };
      return { ...base, expires, endMs };
    }
    const end = Date.parse(p.e + "T23:59:59Z");
    if (!(end > Date.now())) return { error: "code_expired", expires: p.e };
    return { ...base, expires: p.e, endMs: end };
  } catch (e) {
    return { error: "code_invalid" };
  }
}

async function kvGet(env, key) {
  const raw = env.LIMITS ? await env.LIMITS.get(key) : hits.get(key);
  if (raw == null) return null;
  try { return typeof raw === "string" ? JSON.parse(raw) : raw; } catch (e) { return null; }
}
async function kvPut(env, key, val, ttlSec) {
  if (env.LIMITS) await env.LIMITS.put(key, JSON.stringify(val), ttlSec ? { expirationTtl: Math.max(60, Math.ceil(ttlSec)) } : undefined);
  else { hits.set(key, val); if (hits.size > 5000) hits.clear(); }
}

export default {
  async fetch(req, env) {
    const allowed = env.ALLOWED_ORIGIN || "https://issamatougege-dot.github.io";
    const origin = req.headers.get("Origin") || "";
    const h = cors(origin, allowed);
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
    if (url.pathname === "/" && req.method === "GET") return json({ ok: true, service: "Jalona" }, 200, h);
    const isAi = url.pathname === "/api/ai", isSub = url.pathname === "/api/subscription";
    if ((!isAi && !isSub) || req.method !== "POST") return json({ error: "not_found" }, 404, h);
    if (origin !== allowed) return json({ error: "not_granted" }, 403, h);

    let body;
    try { body = await req.json(); } catch { return json({ error: "generic" }, 400, h); }
    const now = Date.now();
    const device = String(body?.device || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);

    // ---------- Abonné : vérification du code ----------
    let sub = null;
    if (body?.code) {
      const v = await verifyCode(body.code, env);
      if (!v) return json({ error: "code_unavailable" }, 400, h);
      if (v.error) return json({ error: v.error, expires: v.expires || null }, 402, h);
      sub = v;
    }

    const BUDGET = num(env.SUB_BUDGET_USD, 2.5), DAILY = num(env.SUB_DAILY, 15), DEVICES = num(env.SUB_DEVICES, 2);
    let srec = null, skey = null;
    if (sub) {
      skey = "s:" + sub.id;
      srec = (await kvGet(env, skey)) || { start: now, usd: 0, day: "", dayCount: 0, devices: [] };
      while (now >= srec.start + 30 * DAY) { srec.start += 30 * DAY; srec.usd = 0; }   // nouvelle période de 30 jours
      const today = new Date(now).toISOString().slice(0, 10);
      if (srec.day !== today) { srec.day = today; srec.dayCount = 0; }
      if (device && !srec.devices.includes(device)) {
        if (srec.devices.length >= DEVICES) return json({ error: "code_devices", devices: DEVICES }, 402, h);
        srec.devices.push(device);
        await kvPut(env, skey, srec, (sub.endMs - now) / 1000 + 40 * 86400);
      }
    }
    const subInfo = () => sub && ({
      name: sub.name, plan: sub.plan, expires: sub.expires,
      budgetLeftPct: Math.max(0, Math.round(100 * (1 - srec.usd / BUDGET))),
      todayLeft: Math.max(0, DAILY - srec.dayCount),
      renews: new Date(srec.start + 30 * DAY).toISOString(),
    });

    if (isSub) {
      if (!sub) return json({ error: "code_invalid" }, 402, h);
      return json({ ok: true, sub: subInfo() }, 200, h);
    }

    if (!env.ANTHROPIC_API_KEY) return json({ error: "not_granted" }, 503, h);
    const prompt = String(body?.prompt || "").slice(0, 90000);
    if (!prompt) return json({ error: "generic" }, 400, h);
    const img = body?.image;
    const imgOk = img && /^image\/(jpeg|png|gif|webp)$/.test(img.media_type) && typeof img.data === "string" && img.data.length < 7e6;

    // ---------- Fiches partagées : une même demande n'est payée qu'une fois ----------
    const MODEL = env.MODEL || "claude-sonnet-5-5";
    const cacheKey = "c:" + await sha256Hex(MODEL + "\n" + prompt + "\n" + (imgOk ? img.media_type + await sha256Hex(img.data) : ""));
    const cached = await kvGet(env, cacheKey);

    // ---------- Contrôle des droits AVANT tout appel payant ----------
    const ip = req.headers.get("CF-Connecting-IP") || "?";
    const MAX = num(env.FREE_LIMIT, 5), DAYS = num(env.PERIOD_DAYS, 5);
    const exempt = (env.EXEMPT_IPS || "").split(",").map((s) => s.trim()).includes(ip);
    let rec = { start: now, used: 0 }, fkey = "u:" + ip;
    let fbReason = "";               // raison du passage sur l'IA de secours (Workers AI)
    let freeLimitBody = null;
    if (sub) {
      if (srec.dayCount >= DAILY) return json({ error: "rate_limited", code: "sub_daily", sub: subInfo() }, 429, h);
      if (!cached && srec.usd >= BUDGET) fbReason = "sub_budget";
    } else if (!exempt) {
      const o = await kvGet(env, fkey);
      if (o && now < o.start + DAYS * DAY) rec = o;
      if (rec.used >= MAX && !cached) {
        const resetAt = rec.start + DAYS * DAY;
        const resetFr = new Date(resetAt).toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
        freeLimitBody = { error: "rate_limited", code: "free_limit", limit: MAX, days: DAYS, remaining: 0, reset: new Date(resetAt).toISOString(), message: "Version gratuite : " + MAX + " demandes tous les " + DAYS + " jours. Ton compteur repart à zéro le " + resetFr + "." };
        fbReason = "free_limit";
      }
    }

    // IA de secours : quota gratuit quotidien de Workers AI, plafonné par appareil et par jour.
    const FB_DAILY = num(env.FALLBACK_DAILY, 10);
    const fbKey = "f:" + (sub ? "s" + sub.id : ip) + ":" + new Date(now).toISOString().slice(0, 10);
    async function fallback() {
      if (!env.AI || env.FALLBACK === "off") return null;
      const used = (await kvGet(env, fbKey)) || { n: 0 };
      if (used.n >= FB_DAILY) return null;
      try {
        const out = await env.AI.run(env.FALLBACK_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
          messages: [
            { role: "system", content: SYSTEM },
            { role: "user", content: prompt.slice(0, 60000) },
          ],
          max_tokens: num(env.FALLBACK_MAX_TOKENS, 4000),
        });
        let t = out && (typeof out.response === "string" ? out.response : out.response ? JSON.stringify(out.response) : "");
        if (!t) return null;
        used.n++;
        await kvPut(env, fbKey, used, 2 * 86400);
        return t;
      } catch (e) {
        return null; // quota épuisé ou modèle indisponible : on garde le message habituel
      }
    }

    let text, cost = 0, usedFallback = false;
    if (cached && cached.text) {
      text = cached.text;
    } else if (fbReason) {
      text = await fallback();
      if (!text) {
        if (fbReason === "free_limit") return json(freeLimitBody, 429, h);
        return json({ error: "rate_limited", code: "sub_budget", sub: subInfo() }, 429, h);
      }
      usedFallback = true;
    } else {
      const content = [];
      if (imgOk) content.push({ type: "image", source: { type: "base64", media_type: img.media_type, data: img.data } });
      content.push({ type: "text", text: prompt });
      const r = await fetch(API, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": env.ANTHROPIC_API_KEY,
          "anthropic-version": "2026-10-21",
          "anthropic-beta": "server-side-fallback-2026-07-01",
        },
        body: JSON.stringify({
          model: MODEL,
          max_tokens: num(env.MAX_TOKENS, 6000),
          fallbacks: "default",
          system: SYSTEM,
          messages: [{ role: "user", content }],
        }),
      });
      if (!r.ok) {
        // Plafond mensuel atteint, crédit épuisé ou surcharge : on bascule sur l'IA de secours.
        text = (r.status === 429 || r.status === 400 || r.status === 402 || r.status === 403 || r.status === 529 || r.status >= 500) ? await fallback() : null;
        if (!text) return json({ error: r.status === 429 ? "rate_limited" : "generic" }, r.status === 429 ? 429 : 502, h);
        usedFallback = true; fbReason = "claude_unavailable";
      } else {
        const msg = await r.json();
        if (msg.stop_reason === "refusal") return json({ error: "generic" }, 422, h);
        text = (msg.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
        const u = msg.usage || {};
        const inTok = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) * 1.25 + (u.cache_read_input_tokens || 0) * 0.1;
        cost = (inTok * num(env.PRICE_IN, 2) + (u.output_tokens || 0) * num(env.PRICE_OUT, 10)) / 1e6;
        if (text && msg.stop_reason !== "max_tokens") await kvPut(env, cacheKey, { text }, num(env.CACHE_DAYS, 30) * 86400);
      }
    }
    const fb = usedFallback ? { fallback: true, fallbackReason: fbReason } : {};

    // ---------- Décompte : l'abonné consomme SON budget, le gratuit son quota ----------
    if (sub) {
      srec.dayCount++;
      srec.usd = Math.round((srec.usd + cost) * 1e6) / 1e6;
      await kvPut(env, skey, srec, (sub.endMs - now) / 1000 + 40 * 86400);
      return json({ text, sub: subInfo(), cached: !!cached, ...fb }, 200, h);
    }
    if (!exempt && !(usedFallback && fbReason === "free_limit")) {
      rec.used++;
      await kvPut(env, fkey, rec, (rec.start + DAYS * DAY - now) / 1000 + 3600);
    }
    return json({ text, limit: exempt ? null : MAX, days: DAYS, remaining: exempt ? null : Math.max(0, MAX - rec.used), reset: new Date(rec.start + DAYS * DAY).toISOString(), cached: !!cached, ...fb }, 200, h);
  },
};
