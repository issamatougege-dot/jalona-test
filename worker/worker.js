// Jalona : serveur de préparation des leçons pour la version web publique.
// Secret à ajouter dans Cloudflare (Settings > Variables and Secrets) : ANTHROPIC_API_KEY
// Variables facultatives : ALLOWED_ORIGIN, MODEL, PER_HOUR (demandes par heure et par appareil)
const API = "https://api.anthropic.com/v1/messages";
const hits = new Map(); // limite indicative par adresse IP (par instance)

function cors(origin, allowed) {
  return {
    "Access-Control-Allow-Origin": origin === allowed ? origin : allowed,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
  };
}
const json = (obj, status, h) => new Response(JSON.stringify(obj), { status, headers: { ...h, "Content-Type": "application/json; charset=utf-8" } });

export default {
  async fetch(req, env) {
    const allowed = env.ALLOWED_ORIGIN || "https://issamatougege-dot.github.io";
    const origin = req.headers.get("Origin") || "";
    const h = cors(origin, allowed);
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
    if (url.pathname === "/" && req.method === "GET") return json({ ok: true, service: "Jalona" }, 200, h);
    if (url.pathname !== "/api/ai" || req.method !== "POST") return json({ error: "not_found" }, 404, h);
    if (origin !== allowed) return json({ error: "not_granted" }, 403, h);
    if (!env.ANTHROPIC_API_KEY) return json({ error: "not_granted" }, 503, h);

    const ip = req.headers.get("CF-Connecting-IP") || "?";
    const MAX = +(env.WEEKLY_LIMIT || 5);
    const exempt = (env.EXEMPT_IPS || "").split(",").map((s) => s.trim()).includes(ip);
    const week = Math.floor((Date.now() / 864e5 + 3) / 7);
    const reset = new Date((7 * week + 4) * 864e5).toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
    const key = "w" + week + ":" + ip;
    let used = 0;
    if (!exempt) { used = env.LIMITS ? (+(await env.LIMITS.get(key)) || 0) : (hits.get(key) || 0); }
    if (!exempt && used >= MAX) return json({ error: "rate_limited", code: "free_limit", limit: MAX, remaining: 0, reset, message: "Version gratuite : " + MAX + " demandes par semaine. Ton compteur repart à zéro le " + reset + "." }, 429, h);
    if (!exempt) { used++; if (env.LIMITS) await env.LIMITS.put(key, String(used), { expirationTtl: 8 * 86400 }); else hits.set(key, used); if (hits.size > 5000) hits.clear(); }

    let body;
    try { body = await req.json(); } catch { return json({ error: "generic" }, 400, h); }
    const prompt = String(body?.prompt || "").slice(0, 90000);
    if (!prompt) return json({ error: "generic" }, 400, h);
    const content = [];
    const img = body?.image;
    if (img && /^image\/(jpeg|png|gif|webp)$/.test(img.media_type) && typeof img.data === "string" && img.data.length < 7e6)
      content.push({ type: "image", source: { type: "base64", media_type: img.media_type, data: img.data } });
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
        model: env.MODEL || "claude-opus-5-5",
        max_tokens: 16000,
        fallbacks: "default",
        system: "Tu prépares du contenu scolaire pour une application de révision destinée à des collégiens. Réponds UNIQUEMENT avec du JSON valide, sans texte autour ni balises de code.",
        messages: [{ role: "user", content }],
      }),
    });
    if (r.status === 429) return json({ error: "rate_limited" }, 429, h);
    if (!r.ok) return json({ error: "generic" }, 502, h);
    const msg = await r.json();
    if (msg.stop_reason === "refusal") return json({ error: "generic" }, 422, h);
    const text = (msg.content || []).filter(b => b.type === "text").map(b => b.text).join("");
    return json({ text, limit: exempt ? null : MAX, remaining: exempt ? null : Math.max(0, MAX - used), reset }, 200, h);
  },
};
