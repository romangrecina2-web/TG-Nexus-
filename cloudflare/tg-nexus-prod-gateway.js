// Production Cloudflare Gateway for TG Nexus.
// This is the source-controlled mirror of the live Worker; secrets remain in Cloudflare.
const ORIGIN = "https://tg-shell-bot-api.onrender.com";
const SANDBOX_ASSETS = new Set([
  "/sandbox-agent",
  "/sandbox-agent.html",
  "/sandbox-agent.js",
  "/sandbox-runtime.html"
]);

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff"
    }
  });
}

export default {
  async fetch(request, env) {
    const incoming = new URL(request.url);
    const path = incoming.pathname;
    const method = request.method.toUpperCase();
    const isHealth = path === "/health" || path === "/health/ready";
    const isWebhook = path === "/telegram/webhook";
    const isApi = path.startsWith("/api/");
    const isGithubCallback = path === "/github/callback";
    const isSandboxAsset = SANDBOX_ASSETS.has(path);

    if (!isHealth && !isWebhook && !isApi && !isGithubCallback && !isSandboxAsset) {
      return json({ ok: false, error: "Not found." }, 404);
    }

    if (
      (isHealth && method !== "GET") ||
      (isWebhook && method !== "POST") ||
      (isGithubCallback && method !== "GET") ||
      (isSandboxAsset && method !== "GET") ||
      (isApi && !["GET", "POST", "OPTIONS"].includes(method))
    ) {
      return json({ ok: false, error: "Method not allowed." }, 405);
    }

    if (method === "OPTIONS" && !isApi) {
      return json({ ok: false, error: "Method not allowed." }, 405);
    }

    const gatewaySecret = String(env.ORIGIN_GATEWAY_SECRET || "").trim();
    const gatewaySecretBytes = new TextEncoder().encode(gatewaySecret).byteLength;
    if (gatewaySecretBytes < 32 || gatewaySecretBytes > 256) {
      return json({ ok: false, error: "Gateway is not configured." }, 503);
    }

    const ip = request.headers.get("cf-connecting-ip") || "unknown";
    const group = isWebhook ? "webhook" : isApi ? "api" : "public";
    const limiter = isWebhook ? env.WEBHOOK_LIMIT : isApi ? env.API_LIMIT : env.PUBLIC_LIMIT;

    try {
      // Prefix production buckets so they cannot consume the isolated test bot's quota.
      const { success } = await limiter.limit({ key: "tg-nexus-prod:" + ip + ":" + group });
      if (!success) return json({ ok: false, error: "Too many requests. Try again later." }, 429);
    } catch {
      // Fail closed: never forward traffic when the edge limiter is unavailable.
      return json({ ok: false, error: "Request protection is temporarily unavailable." }, 503);
    }

    const target = new URL(path + incoming.search, ORIGIN);
    const headers = new Headers(request.headers);
    headers.delete("host");
    headers.delete("cf-connecting-ip");
    headers.delete("cf-ray");
    headers.set("X-TG-Nexus-Gateway", gatewaySecret);

    let upstream;
    try {
      upstream = await fetch(new Request(target.toString(), {
        method,
        headers,
        body: ["GET", "HEAD"].includes(method) ? undefined : request.body,
        redirect: "manual"
      }));
    } catch {
      return json({ ok: false, error: "Upstream temporarily unavailable." }, 502);
    }

    const responseHeaders = new Headers(upstream.headers);
    responseHeaders.set("cache-control", "no-store");
    responseHeaders.delete("server");

    if (isHealth) {
      let data;
      try {
        data = await upstream.json();
      } catch {
        return json({ ok: false, error: "Invalid upstream health response." }, 502);
      }
      return json({
        ok: Boolean(data && data.ok),
        ready: Boolean(data && data.ready),
        service: "tg-nexus-production-gateway",
        upstreamStatus: upstream.status
      }, upstream.status);
    }

    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders
    });
  }
};
