/*
 * Private Kahoot Bare transport for Cloudflare Workers.
 *
 * Implements the server side of the TompHTTP Bare protocol:
 * https://github.com/tomphttp/specifications
 *
 * - Bare v2 is used by the bundled Ultraviolet client.
 * - Bare v3 is used by the bundled Dynamic client.
 *
 * The frontend is hosted on GitHub Pages, which cannot run the Node bare server,
 * so both protocol versions live in this one Worker.
 */

const VERSIONS = ["v2", "v3"];
const BARE_PATH = /^\/v([23])(\/.*)?$/;
const SPLIT_HEADER_SIZE = 3000;
const EMPTY_STATUS = new Set([101, 204, 205, 304]);
const META_TTL_MS = 30_000;
const BARE_HEADER_CHUNKS = Array.from(
  { length: 32 },
  (_, index) => `x-bare-headers-${index}`
);

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS",
  "access-control-allow-headers": [
    "x-bare-url",
    "x-bare-protocol",
    "x-bare-host",
    "x-bare-port",
    "x-bare-path",
    "x-bare-headers",
    "x-bare-forward-headers",
    "x-bare-pass-headers",
    "x-bare-pass-status",
    "x-bare-id",
    "x-bare-proxy-ip",
    "x-bare-proxy-port",
    ...BARE_HEADER_CHUNKS,
    "content-type",
    "accept",
    "accept-language",
    "range",
  ].join(", "),
  "access-control-expose-headers": [
    "x-bare-status",
    "x-bare-status-text",
    "x-bare-headers",
    ...BARE_HEADER_CHUNKS,
  ].join(", "),
  "access-control-max-age": "86400",
};

const FORBIDDEN_REQUEST_HEADERS = new Set([
  "accept-encoding",
  "connection",
  "content-length",
  "host",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
]);

const DEFAULT_FORWARD_HEADERS = ["accept-encoding", "accept-language"];
const DEFAULT_PASS_HEADERS = ["content-type", "last-modified"];
const CACHE_FORWARD_HEADERS = [
  "if-modified-since",
  "if-none-match",
  "cache-control",
];
const CACHE_PASS_HEADERS = ["cache-control", "etag"];
const CACHE_PASS_STATUS = 304;

const memoryMetadata = new Map();

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS,
      "content-type": "application/json; charset=utf-8",
      ...extra,
    },
  });
}

function bareError(status, code, message, id = "error") {
  return json({ code, id, message }, status);
}

function splitList(value) {
  if (!value) return [];
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function joinHeader(headers, name) {
  const direct = headers.get(name);
  if (direct !== null) return direct;

  const chunks = [];
  for (let index = 0; index < 32; index++) {
    const chunk = headers.get(`${name}-${index}`);
    if (chunk === null) break;
    chunks.push(chunk.startsWith(";") ? chunk.slice(1) : chunk);
  }
  return chunks.length ? chunks.join("") : null;
}

function parseBareHeaders(headers) {
  const source = joinHeader(headers, "x-bare-headers");
  if (source === null) {
    throw new Error("Missing x-bare-headers.");
  }

  let parsed;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw new Error("x-bare-headers was not valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("x-bare-headers was not an object.");
  }
  return parsed;
}

function targetHeadersFrom(bareHeaders, forwardHeaders, request) {
  const headers = new Headers();

  for (const [name, value] of Object.entries(bareHeaders)) {
    const key = name.toLowerCase();
    if (FORBIDDEN_REQUEST_HEADERS.has(key)) continue;
    if (typeof value === "string") {
      headers.set(name, value);
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string") headers.append(name, item);
      }
    }
  }

  for (const name of forwardHeaders) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  return headers;
}

function remoteUrlFromV2Headers(headers, allowWebSocket = false) {
  const protocol = headers.get("x-bare-protocol");
  const host = headers.get("x-bare-host");
  const port = headers.get("x-bare-port");
  const path = headers.get("x-bare-path");
  if (!protocol || !host || port === null || path === null) {
    throw new Error("Missing x-bare-protocol, x-bare-host, x-bare-port or x-bare-path.");
  }
  const protocols = allowWebSocket
    ? ["http:", "https:", "ws:", "wss:"]
    : ["http:", "https:"];
  if (!protocols.includes(protocol)) {
    throw new Error("Only HTTP and HTTPS targets are supported here.");
  }
  if (!/^\d+$/.test(port)) {
    throw new Error("x-bare-port was not a valid integer.");
  }
  return new URL(`${protocol}//${host}:${port}${path.startsWith("/") ? path : `/${path}`}`);
}

function remoteUrlFromV3Headers(headers) {
  const direct = headers.get("x-bare-url");
  if (direct !== null) {
    const url = new URL(direct);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("Only http and https targets are supported.");
    }
    return url;
  }
  return remoteUrlFromV2Headers(headers);
}

function splitHeaderSet(values) {
  const result = {};
  const serialised = JSON.stringify(values);
  if (serialised.length <= SPLIT_HEADER_SIZE) {
    result["x-bare-headers"] = serialised;
    return result;
  }

  let index = 0;
  for (let offset = 0; offset < serialised.length; offset += SPLIT_HEADER_SIZE) {
    result[`x-bare-headers-${index++}`] =
      ";" + serialised.slice(offset, offset + SPLIT_HEADER_SIZE);
  }
  return result;
}

function responseHeaderObject(response) {
  const values = {};
  for (const [name, value] of response.headers) {
    const key = name.toLowerCase();
    if (
      key === "content-encoding" ||
      key === "content-length" ||
      key === "connection" ||
      key === "transfer-encoding" ||
      key === "set-cookie"
    ) {
      continue;
    }
    values[key] = value;
  }

  let setCookies = [];
  if (typeof response.headers.getSetCookie === "function") {
    setCookies = response.headers.getSetCookie();
  } else {
    const joined = response.headers.get("set-cookie");
    if (joined) setCookies = [joined];
  }
  if (setCookies.length) values["set-cookie"] = setCookies;
  return values;
}

function statusTextFor(status) {
  const texts = {
    101: "Switching Protocols",
    200: "OK",
    201: "Created",
    202: "Accepted",
    203: "Non-Authoritative Information",
    204: "No Content",
    205: "Reset Content",
    206: "Partial Content",
    301: "Moved Permanently",
    302: "Found",
    303: "See Other",
    304: "Not Modified",
    307: "Temporary Redirect",
    308: "Permanent Redirect",
    400: "Bad Request",
    401: "Unauthorized",
    403: "Forbidden",
    404: "Not Found",
    405: "Method Not Allowed",
    408: "Request Timeout",
    409: "Conflict",
    410: "Gone",
    413: "Payload Too Large",
    415: "Unsupported Media Type",
    418: "I'm a teapot",
    422: "Unprocessable Entity",
    429: "Too Many Requests",
    500: "Internal Server Error",
    501: "Not Implemented",
    502: "Bad Gateway",
    503: "Service Unavailable",
    504: "Gateway Timeout",
  };
  return texts[status] || "";
}

function metaRequest(id) {
  return new Request(`https://private-kahoot-bare.internal/metadata/${id}`);
}

async function putMetadata(id, value) {
  const record = { ...value, expires: Date.now() + META_TTL_MS };
  memoryMetadata.set(id, record);
  try {
    await caches.default.put(
      metaRequest(id),
      new Response(JSON.stringify(record), {
        headers: {
          "content-type": "application/json",
          "cache-control": `public, max-age=${Math.floor(META_TTL_MS / 1000)}`,
        },
      })
    );
  } catch {
    // The in-memory copy still covers the common same-isolate case.
  }
}

async function getMetadata(id) {
  const local = memoryMetadata.get(id);
  if (local && local.expires > Date.now()) return local;
  if (local) memoryMetadata.delete(id);

  try {
    const cached = await caches.default.match(metaRequest(id));
    if (cached) {
      const value = await cached.json();
      if (value && value.expires > Date.now()) return value;
    }
  } catch {
    // Cache API is unavailable or this entry expired.
  }
  return null;
}

async function deleteMetadata(id) {
  memoryMetadata.delete(id);
  try {
    await caches.default.delete(metaRequest(id));
  } catch {
    // Nothing else to clean up.
  }
}

function createMetadataId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function requestInit(request) {
  const init = {
    method: request.method,
    headers: null,
    redirect: "manual",
  };
  if (request.method !== "GET" && request.method !== "HEAD" && request.body) {
    init.body = request.body;
  }
  return init;
}

async function tunnelHttpV2(request) {
  const search = new URL(request.url).searchParams;
  const cacheMode = search.has("cache");

  let remote;
  let bareHeaders;
  try {
    remote = remoteUrlFromV2Headers(request.headers);
    bareHeaders = parseBareHeaders(request.headers);
  } catch (error) {
    return bareError(400, "INVALID_BARE_HEADER", error.message);
  }

  const forwardHeaders = [
    ...DEFAULT_FORWARD_HEADERS,
    ...(cacheMode ? CACHE_FORWARD_HEADERS : []),
    ...splitList(request.headers.get("x-bare-forward-headers")),
  ];
  const passHeaders = [
    ...DEFAULT_PASS_HEADERS,
    ...(cacheMode ? CACHE_PASS_HEADERS : []),
    ...splitList(request.headers.get("x-bare-pass-headers")),
  ];
  const passStatus = splitList(request.headers.get("x-bare-pass-status"))
    .map((value) => Number.parseInt(value, 10))
    .filter((value) => Number.isFinite(value));
  if (cacheMode) passStatus.push(CACHE_PASS_STATUS);

  const init = requestInit(request);
  init.headers = targetHeadersFrom(bareHeaders, forwardHeaders, request);
  init.headers.set("accept-encoding", "identity");

  let response;
  try {
    response = await fetch(remote.href, init);
  } catch (error) {
    return bareError(502, "CONNECTION_REFUSED", `The target could not be reached: ${error.message}`);
  }

  const status = passStatus.includes(response.status) ? response.status : 200;
  const headers = new Headers(CORS);

  for (const name of passHeaders) {
    const value = response.headers.get(name);
    if (value !== null) headers.set(name, value);
  }

  if (status !== CACHE_PASS_STATUS) {
    headers.set("x-bare-status", String(response.status));
    headers.set("x-bare-status-text", statusTextFor(response.status));
    for (const [name, value] of Object.entries(
      splitHeaderSet(responseHeaderObject(response))
    )) {
      headers.set(name, value);
    }
  }

  const body =
    EMPTY_STATUS.has(status) || request.method === "HEAD" ? null : response.body;
  return new Response(body, { status, headers });
}

async function tunnelHttpV3(request) {
  let remote;
  let bareHeaders;
  try {
    remote = remoteUrlFromV3Headers(request.headers);
    bareHeaders = parseBareHeaders(request.headers);
  } catch (error) {
    return bareError(400, "INVALID_BARE_HEADER", error.message);
  }

  const forwardHeaders = [
    ...DEFAULT_FORWARD_HEADERS,
    ...splitList(request.headers.get("x-bare-forward-headers")),
  ];
  const passHeaders = [
    ...DEFAULT_PASS_HEADERS,
    ...splitList(request.headers.get("x-bare-pass-headers")),
  ];
  const passStatus = splitList(request.headers.get("x-bare-pass-status"))
    .map((value) => Number.parseInt(value, 10))
    .filter((value) => Number.isFinite(value));

  const init = requestInit(request);
  init.headers = targetHeadersFrom(bareHeaders, forwardHeaders, request);
  init.headers.set("accept-encoding", "identity");

  let response;
  try {
    response = await fetch(remote.href, init);
  } catch (error) {
    return bareError(502, "CONNECTION_REFUSED", `The target could not be reached: ${error.message}`);
  }

  const status = passStatus.includes(response.status) ? response.status : 200;
  const headers = new Headers(CORS);

  for (const name of passHeaders) {
    const value = response.headers.get(name);
    if (value !== null) headers.set(name, value);
  }

  if (status !== CACHE_PASS_STATUS) {
    headers.set("x-bare-status", String(response.status));
    headers.set("x-bare-status-text", statusTextFor(response.status));
    for (const [name, value] of Object.entries(
      splitHeaderSet(responseHeaderObject(response))
    )) {
      headers.set(name, value);
    }
  }

  const body =
    EMPTY_STATUS.has(status) || request.method === "HEAD" ? null : response.body;
  return new Response(body, { status, headers });
}

async function newWebSocketMetaV2(request) {
  let remote;
  let bareHeaders;
  try {
    remote = remoteUrlFromV2Headers(request.headers, true);
    bareHeaders = parseBareHeaders(request.headers);
  } catch (error) {
    return bareError(400, "INVALID_BARE_HEADER", error.message);
  }

  const forwardHeaders = [
    ...DEFAULT_FORWARD_HEADERS,
    ...splitList(request.headers.get("x-bare-forward-headers")),
  ];
  const id = createMetadataId();
  await putMetadata(id, {
    v: 2,
    remote: remote.href,
    headers: bareHeaders,
    forwardHeaders,
  });

  return new Response(id, {
    headers: {
      ...CORS,
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

async function webSocketMetaV2(request) {
  const id = request.headers.get("x-bare-id");
  if (!id) {
    return bareError(400, "MISSING_BARE_HEADER", "Missing x-bare-id.");
  }

  const meta = await getMetadata(id);
  if (!meta || meta.v !== 2) {
    await deleteMetadata(id);
    return bareError(400, "MISSING_BARE_HEADER", "Unknown WebSocket metadata.");
  }
  await deleteMetadata(id);

  const headers = new Headers(CORS);
  headers.set("x-bare-status", "101");
  headers.set("x-bare-status-text", "Switching Protocols");
  headers.set(
    "x-bare-headers",
    JSON.stringify(meta.response?.headers || {})
  );
  return new Response(null, { status: 200, headers });
}

function firstSocketMessage(socket, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for the WebSocket connect packet."));
    }, timeoutMs);

    function cleanup() {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.removeEventListener("message", onMessage);
      socket.removeEventListener("close", onClose);
      socket.removeEventListener("error", onError);
    }

    function onMessage(event) {
      cleanup();
      if (typeof event.data !== "string") {
        reject(new Error("The WebSocket connect packet was not text."));
        return;
      }
      try {
        resolve(JSON.parse(event.data));
      } catch {
        reject(new Error("The WebSocket connect packet was not valid JSON."));
      }
    }

    function onClose() {
      cleanup();
      reject(new Error("The WebSocket closed before the connect packet."));
    }

    function onError() {
      cleanup();
      reject(new Error("The WebSocket errored before the connect packet."));
    }

    socket.addEventListener("message", onMessage);
    socket.addEventListener("close", onClose);
    socket.addEventListener("error", onError);
  });
}

function closeSocket(socket, code = 1000, reason = "closed") {
  try {
    socket.close(code, reason);
  } catch {
    try {
      socket.close();
    } catch {
      // Already closed.
    }
  }
}

function targetSocketHeaders(connectHeaders, forwardHeaders, request) {
  const headers = targetHeadersFrom(connectHeaders || {}, [], null);
  for (const name of forwardHeaders) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  return headers;
}

async function tunnelSocketV2(request) {
  const protocolHeader = request.headers.get("sec-websocket-protocol");
  if (!protocolHeader) {
    return new Response("Missing WebSocket protocol", { status: 400 });
  }
  const id = protocolHeader.split(",")[0].trim();
  const meta = await getMetadata(id);
  if (!meta || meta.v !== 2) {
    return new Response("Unknown WebSocket metadata", { status: 400 });
  }

  const target = new URL(meta.remote);
  if (target.protocol !== "ws:" && target.protocol !== "wss:") {
    return new Response("Only ws and wss targets are supported", { status: 400 });
  }

  const headers = targetSocketHeaders(meta.headers, meta.forwardHeaders, request);
  headers.set("upgrade", "websocket");

  const upstreamUrl = target.href.replace(/^ws/, "http");
  let upstream;
  try {
    upstream = await fetch(upstreamUrl, {
      headers,
      method: "GET",
      redirect: "manual",
    });
  } catch (error) {
    return new Response(`The target could not be reached: ${error.message}`, {
      status: 502,
    });
  }

  const remote = upstream.webSocket;
  if (!remote) {
    return new Response("The target did not accept the WebSocket upgrade", {
      status: 502,
    });
  }
  remote.accept();

  meta.response = {
    status: 101,
    statusText: "Switching Protocols",
    headers: responseHeaderObject(upstream),
  };
  await putMetadata(id, meta);

  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  server.accept();

  remote.addEventListener("message", (event) => {
    try {
      server.send(event.data);
    } catch {
      closeSocket(remote);
    }
  });
  server.addEventListener("message", (event) => {
    try {
      remote.send(event.data);
    } catch {
      closeSocket(server);
    }
  });
  remote.addEventListener("close", (event) => closeSocket(server, event.code, event.reason));
  server.addEventListener("close", (event) => closeSocket(remote, event.code, event.reason));
  remote.addEventListener("error", () => closeSocket(server, 1011, "remote error"));
  server.addEventListener("error", () => closeSocket(remote, 1011, "client error"));

  const responseHeaders = new Headers();
  responseHeaders.set("sec-websocket-protocol", id);
  return new Response(null, {
    status: 101,
    headers: responseHeaders,
    webSocket: client,
  });
}

async function runSocketV3(server, request) {
  let remote = null;
  try {
    const connect = await firstSocketMessage(server);
    if (!connect || connect.type !== "connect" || typeof connect.remote !== "string") {
      throw new Error("The first WebSocket message was not a connect packet.");
    }

    const target = new URL(connect.remote);
    if (target.protocol !== "ws:" && target.protocol !== "wss:") {
      throw new Error("Only ws and wss targets are supported.");
    }

    const headers = targetSocketHeaders(
      connect.headers || {},
      connect.forwardHeaders || [],
      request
    );
    if (Array.isArray(connect.protocols) && connect.protocols.length) {
      headers.set("sec-websocket-protocol", connect.protocols.join(", "));
    }
    headers.set("upgrade", "websocket");

    const upstreamUrl = target.href.replace(/^ws/, "http");
    const upstream = await fetch(upstreamUrl, {
      headers,
      method: "GET",
      redirect: "manual",
    });
    remote = upstream.webSocket;
    if (!remote) throw new Error("The target did not accept the WebSocket upgrade.");
    remote.accept();

    let setCookies = [];
    if (typeof upstream.headers.getSetCookie === "function") {
      setCookies = upstream.headers.getSetCookie();
    } else {
      const joined = upstream.headers.get("set-cookie");
      if (joined) setCookies = [joined];
    }

    server.send(
      JSON.stringify({
        type: "open",
        protocol: remote.protocol || "",
        setCookies,
      })
    );

    remote.addEventListener("message", (event) => {
      try {
        server.send(event.data);
      } catch {
        closeSocket(remote);
      }
    });
    server.addEventListener("message", (event) => {
      try {
        remote.send(event.data);
      } catch {
        closeSocket(server);
      }
    });
    remote.addEventListener("close", (event) => closeSocket(server, event.code, event.reason));
    server.addEventListener("close", (event) => closeSocket(remote, event.code, event.reason));
    remote.addEventListener("error", () => closeSocket(server, 1011, "remote error"));
    server.addEventListener("error", () => closeSocket(remote, 1011, "client error"));
  } catch (error) {
    try {
      server.send(JSON.stringify({ type: "error", message: error.message }));
    } catch {
      // The socket may already be gone.
    }
    closeSocket(server, 1011, "proxy error");
    if (remote) closeSocket(remote);
  }
}

function tunnelSocketV3(request) {
  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  server.accept();

  // The 101 response must be returned before the browser can send its connect
  // packet, so the upstream handshake runs after the response is handed back.
  runSocketV3(server, request);

  return new Response(null, { status: 101, webSocket: client });
}

async function handle(request) {
  const url = new URL(request.url);

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS });
  }

  if (url.pathname === "/" || url.pathname === "") {
    if (request.method === "GET") {
      return json({
        versions: VERSIONS,
        language: "Cloudflare-Workers",
        memoryUsage: 0,
        maintainer: { email: "private-kahoot@localhost" },
        project: {
          name: "private-kahoot-bare-worker",
          description: "Bare v2/v3 transport for the private Kahoot frontend",
          version: "1.0.0",
          repository: "https://github.com/damonrosshutchins-boop/Private-Kahoot",
        },
      });
    }
    return bareError(405, "METHOD_NOT_ALLOWED", "Use GET for the server manifest.");
  }

  const match = url.pathname.match(BARE_PATH);
  if (!match) {
    return bareError(404, "NOT_FOUND", "No Bare endpoint lives at this path.");
  }

  const version = match[1];
  const rest = match[2] || "/";
  const upgrade = request.headers.get("upgrade")?.toLowerCase() === "websocket";

  if (version === "2") {
    if (rest === "/ws-new-meta") return newWebSocketMetaV2(request);
    if (rest === "/ws-meta") return webSocketMetaV2(request);
    if (rest === "/" || rest === "") {
      return upgrade ? tunnelSocketV2(request) : tunnelHttpV2(request);
    }
    return bareError(404, "NOT_FOUND", "No Bare v2 endpoint lives at this path.");
  }

  if (version === "3") {
    if (rest === "/" || rest === "") {
      return upgrade ? tunnelSocketV3(request) : tunnelHttpV3(request);
    }
    return bareError(404, "NOT_FOUND", "No Bare v3 endpoint lives at this path.");
  }

  return bareError(404, "NOT_FOUND", "No Bare endpoint lives at this path.");
}

export default {
  async fetch(request) {
    try {
      return await handle(request);
    } catch (error) {
      return bareError(500, "UNKNOWN", error instanceof Error ? error.message : String(error));
    }
  },
};
