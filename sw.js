importScripts("./config.js?v=7");
importScripts("./work/dynamic.config.js?v=7");
importScripts("./work/dynamic.worker.js?v=7");

const dynamic = new Dynamic();
const AUTH_CACHE = "private-kahoot-auth-v1";
const AUTH_KEY = "private-kahoot-unlocked";
const AUTH_TTL = 12 * 60 * 60 * 1000;
const ALLOWED_HOSTS = [
  "x-network.lol",
  "kahoot.it",
  "kahoot.com",
  "fonts.googleapis.com",
  "fonts.gstatic.com",
];

self.dynamic = dynamic;

self.addEventListener("activate", (event) => {
  event.waitUntil(caches.delete("__dynamic$files"));
});

function encodeTarget(value) {
  return encodeURIComponent(
    value
      .split("")
      .map((character, index) =>
        index % 2
          ? String.fromCharCode(character.charCodeAt(0) ^ 2)
          : character
      )
      .join("")
  );
}

function rewriteTargetHtml(response) {
  const type = response.headers.get("content-type") || "";
  if (!type.toLowerCase().includes("text/html")) return response;

  return response.text().then((html) => {
    if (!/(?:x-network\.lol|kahoot\.it|kahoot\.com)/i.test(html)) {
      return new Response(html, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }

    const prefix = self.__dynamic$config.prefix;
    const rewritten = html.replace(
      /(src|href|action|data)=(["'])(https?:\/\/(?:[^"']*\.)?(?:x-network\.lol|kahoot\.it|kahoot\.com)(?:\/[^"']*)?)\2/gi,
      (match, attribute, quote, url) =>
        attribute + "=" + quote + prefix + encodeTarget(url) + quote
    );

    const headers = new Headers(response.headers);
    headers.delete("content-length");
    return new Response(rewritten, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  });
}

function allowedHost(value) {
  try {
    const host = new URL(value).hostname.toLowerCase();
    return ALLOWED_HOSTS.some(
      (allowed) => host === allowed || host.endsWith("." + allowed)
    );
  } catch (_) {
    return false;
  }
}

async function requestedTarget(request) {
  const config = self.__dynamic$config;
  if (!config) return null;

  const url = new URL(request.url);
  if (!url.pathname.startsWith(config.prefix)) return null;

  const rest = url.pathname.slice(config.prefix.length);
  if (rest === "route") {
    if (request.method === "GET") return url.searchParams.get("url");
    if (request.method === "POST") {
      try {
        const form = await request.clone().formData();
        return form.get("url");
      } catch (_) {
        return null;
      }
    }
    return null;
  }
  if (!rest || rest.startsWith("caches/") || /%2f/i.test(rest)) return null;

  try {
    return dynamic.url.decode(rest);
  } catch (_) {
    return null;
  }
}

async function unlocked() {
  const cache = await caches.open(AUTH_CACHE);
  const response = await cache.match(AUTH_KEY);
  if (!response) return false;

  try {
    const state = await response.json();
    if (state.expires && state.expires > Date.now()) return true;
  } catch (_) {
    // Old or malformed state must not keep the gate open.
  }

  await cache.delete(AUTH_KEY);
  return false;
}

async function redirectDynamicAsset(event) {
  const config = self.__dynamic$config;
  const rewriter = self.__dynamic;
  if (!config || !rewriter || !rewriter.encoding) return null;

  const prefix = config.prefix;
  const url = new URL(event.request.url);
  if (!url.pathname.startsWith(prefix)) return null;

  const relative = url.pathname.slice(prefix.length);
  if (
    !relative ||
    relative === "route" ||
    relative.startsWith("caches/") ||
    /%2f/i.test(relative)
  ) {
    return null;
  }

  let referrer = event.request.referrer;
  if (!referrer && event.clientId) {
    const client = await self.clients.get(event.clientId);
    if (client) referrer = client.url;
  }
  if (!referrer) return null;

  let target;
  try {
    target = rewriter.url.decode(referrer);
  } catch {
    return null;
  }
  if (!/^https?:\/\//i.test(target)) return null;

  const remote = new URL(relative + url.search, target).href;
  const encoded = rewriter.encoding.encode(remote);
  return Response.redirect(url.origin + prefix + encoded, 302);
}

self.addEventListener("message", (event) => {
  if (!event.data || event.data.type !== "private-kahoot-unlock") return;

  event.waitUntil(
    caches
      .open(AUTH_CACHE)
      .then((cache) =>
        cache.put(
          AUTH_KEY,
          new Response(JSON.stringify({ expires: Date.now() + AUTH_TTL }), {
            headers: { "content-type": "application/json" },
          })
        )
      )
      .then(() => {
        if (event.source && event.source.postMessage) {
          event.source.postMessage({ type: "private-kahoot-unlocked" });
        }
      })
  );
});

self.addEventListener("fetch", (event) => {
  event.respondWith(
    (async function () {
      const config = self.__dynamic$config;
      const target = await requestedTarget(event.request);
      if (target && /^https?:\/\//i.test(target) && !allowedHost(target)) {
        return new Response("This proxy is limited to the configured target.", {
          status: 403,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }

      if (
        config &&
        event.request.mode === "navigate" &&
        event.request.url.startsWith(location.origin + config.prefix)
      ) {
        if (!(await unlocked())) {
          return Response.redirect(
            location.origin + self.__PRIVATE_KAHOOT_BASE__ + "index.html",
            302
          );
        }
      }

      const assetRedirect = await redirectDynamicAsset(event);
      if (assetRedirect) return assetRedirect;

      if (await dynamic.route(event)) {
        const response = await dynamic.fetch(event);
        return await rewriteTargetHtml(response);
      }

      return await fetch(event.request);
    })()
  );
});
