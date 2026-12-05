const QFT_URL = "https://qft.quanfangtongvip.com/api/wechat/smart/device/detail?deviceType=2";
const PUSH_URL = "https://api.pushover.net/1/messages.json";
export const THRESHOLD_CENTS = 1000;

export class MonitorError extends Error {
  constructor(code) { super(code); this.code = code; }
}

export function beijingDate(now = Date.now()) {
  return new Date(now + 8 * 3600000).toISOString().slice(0, 10);
}

export function amountCents(value) {
  if ((typeof value !== "number" && typeof value !== "string") ||
      !/^-?\d+(?:\.\d{1,2})?$/.test(String(value))) throw new MonitorError("INVALID_BALANCE");
  const cents = Math.round(Number(value) * 100);
  if (!Number.isSafeInteger(cents)) throw new MonitorError("INVALID_BALANCE");
  return cents;
}

function headerEnd(bytes) {
  for (let i = 0; i + 3 < bytes.length; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) return i;
  }
  return -1;
}

function concatBytes(chunks) {
  const bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}

export function parseHttpBytes(bytes) {
  const end = headerEnd(bytes);
  if (end < 0 || end > 65536) throw new MonitorError("TCP_INVALID_HEADERS");
  const lines = new TextDecoder().decode(bytes.subarray(0, end)).split("\r\n");
  const match = /^HTTP\/1\.[01] (\d{3})\b/.exec(lines.shift());
  if (!match) throw new MonitorError("TCP_INVALID_STATUS");
  const headers = new Headers();
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon < 1) throw new MonitorError("TCP_INVALID_HEADERS");
    headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }
  let body = bytes.subarray(end + 4);
  const transfer = headers.get("Transfer-Encoding") || "";
  if (/chunked/i.test(transfer)) {
    const pieces = [];
    let position = 0;
    while (true) {
      let lineEnd = -1;
      for (let i = position; i + 1 < body.length; i++) if (body[i] === 13 && body[i + 1] === 10) { lineEnd = i; break; }
      if (lineEnd < 0) throw new MonitorError("TCP_INCOMPLETE_RESPONSE");
      const sizeText = new TextDecoder().decode(body.subarray(position, lineEnd)).split(";")[0];
      if (!/^[a-fA-F0-9]+$/.test(sizeText)) throw new MonitorError("TCP_INVALID_CHUNK");
      const size = Number.parseInt(sizeText, 16);
      position = lineEnd + 2;
      if (size === 0) break;
      if (position + size + 2 > body.length || body[position + size] !== 13 || body[position + size + 1] !== 10) throw new MonitorError("TCP_INCOMPLETE_RESPONSE");
      pieces.push(body.subarray(position, position + size));
      position += size + 2;
    }
    body = concatBytes(pieces);
  } else if (headers.has("Content-Length")) {
    const value = headers.get("Content-Length");
    if (!/^\d+$/.test(value)) throw new MonitorError("TCP_INVALID_LENGTH");
    const size = Number(value);
    if (body.length < size) throw new MonitorError("TCP_INCOMPLETE_RESPONSE");
    body = body.subarray(0, size);
  }
  return { status: Number(match[1]), headers, body };
}

async function fetchQftViaTls(url, init) {
  if (url !== QFT_URL) throw new MonitorError("INVALID_QUERY_DESTINATION");
  const { connect } = await import("cloudflare:sockets");
  // Use the official hostname for TLS identity verification. Never disable TLS checks.
  // This socket path also avoids the failing fetch-to-CDN transport.
  const socket = connect({ hostname: "qft.quanfangtongvip.com", port: 443 }, { secureTransport: "on" });
  socket.closed.catch(() => {});
  const timer = setTimeout(() => { socket.close().catch(() => {}); }, 20000);
  try {
    await socket.opened;
    const requestHeaders = new Headers(init.headers);
    requestHeaders.set("Host", "qft.quanfangtongvip.com");
    requestHeaders.set("Connection", "close");
    requestHeaders.set("Accept-Encoding", "identity");
    requestHeaders.set("User-Agent", "qft-electricity-monitor/1.0");
    const request = "GET /api/wechat/smart/device/detail?deviceType=2 HTTP/1.1\r\n" +
      [...requestHeaders].map(([key, value]) => `${key}: ${value}\r\n`).join("") + "\r\n";
    const writer = socket.writable.getWriter();
    await writer.write(new TextEncoder().encode(request));
    writer.releaseLock();
    const reader = socket.readable.getReader();
    const chunks = [];
    let size = 0;
    let expected = null;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        chunks.push(value);
        size += value.length;
        if (size > 2 * 1024 * 1024 + 65536) throw new MonitorError("RESPONSE_TOO_LARGE");
        if (expected === null) {
          const beginning = concatBytes(chunks);
          const end = headerEnd(beginning);
          if (end >= 0) {
            const text = new TextDecoder().decode(beginning.subarray(0, end));
            const length = /\r\nContent-Length:\s*(\d+)\s*(?:\r\n|$)/i.exec(text);
            expected = length ? end + 4 + Number(length[1]) : Infinity;
          } else if (size > 65536) throw new MonitorError("TCP_INVALID_HEADERS");
        }
        if (size >= expected && expected !== null) break;
      }
    } finally { reader.releaseLock(); }
    const parsed = parseHttpBytes(concatBytes(chunks));
    let body = parsed.body;
    const encoding = parsed.headers.get("Content-Encoding");
    if (encoding && encoding !== "identity") {
      if (!["gzip", "deflate"].includes(encoding)) throw new MonitorError("TCP_UNSUPPORTED_ENCODING");
      body = new Response(body).body.pipeThrough(new DecompressionStream(encoding));
    }
    return new Response(body, { status: parsed.status, headers: { "Content-Type": "application/json" } });
  } finally {
    clearTimeout(timer);
    await socket.close().catch(() => {});
  }
}

async function boundedJson(response, limit = 2 * 1024 * 1024) {
  if (!response.body) throw new MonitorError("EMPTY_RESPONSE");
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); throw new MonitorError("RESPONSE_TOO_LARGE"); }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    if (error instanceof MonitorError) throw error;
    throw new MonitorError("INVALID_RESPONSE");
  } finally { reader.releaseLock(); }
}

export async function queryBalance(env, options = {}) {
  const fetcher = options.fetcher || fetchQftViaTls;
  const sleeper = options.sleeper || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  if (!env.QFT_TOKEN) throw new MonitorError("MISSING_CREDENTIAL");
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetcher(QFT_URL, {
        headers: { token: env.QFT_TOKEN, companyUrl: env.QFT_COMPANY_URL || "",
                   Accept: "application/json", "Content-Type": "application/json; charset=UTF-8" },
        redirect: "manual", signal: AbortSignal.timeout(15000),
      });
      if ([401, 403].includes(response.status)) throw new MonitorError("AUTH_EXPIRED");
      if (!response.ok) throw new MonitorError("UPSTREAM_HTTP_" + response.status);
      const result = await boundedJson(response);
      if ([401, 402].includes(Number(result?.code))) throw new MonitorError("AUTH_EXPIRED");
      if (result?.code !== 200) {
        const message = String(result?.message || result?.msg || "");
        if (Number(result?.code) === 300 && /电表.*升级|更新APP版本/.test(message)) throw new MonitorError("METER_UPGRADE_REQUIRED");
        throw new MonitorError("UPSTREAM_API_" + Number(result?.code));
      }
      if (!Array.isArray(result.data)) throw new MonitorError("INVALID_BALANCE");
      const meters = result.data.filter(item => item && String(item.deviceType) === "2");
      if (meters.length !== 1) throw new MonitorError(meters.length ? "AMBIGUOUS_ELECTRICITY_METERS" : "ELECTRICITY_METER_NOT_FOUND");
      return amountCents(meters[0].surplusAmount);
    } catch (error) {
      last = error instanceof MonitorError ? error : new MonitorError("QUERY_NETWORK_ERROR");
      if (!(error instanceof MonitorError)) {
        last.detail = `${error?.name || "Error"}: ${error?.message || "request failed"}`
          .replaceAll(env.QFT_TOKEN, "[redacted]").slice(0, 240);
      }
      if (["AUTH_EXPIRED", "MISSING_CREDENTIAL", "INVALID_BALANCE", "METER_UPGRADE_REQUIRED", "AMBIGUOUS_ELECTRICITY_METERS", "ELECTRICITY_METER_NOT_FOUND"].includes(last.code)) throw last;
      if (attempt < 2) await sleeper(1000 * (attempt + 1));
    }
  }
  throw last;
}

export async function push(env, title, message, priority, options = {}) {
  if (!env.PUSHOVER_APP_TOKEN || !env.PUSHOVER_USER_KEY) throw new MonitorError("PUSH_CREDENTIAL_MISSING");
  const fetcher = options.fetcher || fetch;
  try {
    const body = new URLSearchParams({ token: env.PUSHOVER_APP_TOKEN, user: env.PUSHOVER_USER_KEY,
      device: env.PUSHOVER_DEVICE || "iphone", title, message, priority: String(priority) });
    const response = await fetcher(PUSH_URL, { method: "POST", body,
      redirect: "manual", signal: AbortSignal.timeout(15000) });
    const result = await boundedJson(response, 65536);
    if (!response.ok || result.status !== 1) throw new MonitorError("PUSH_REJECTED");
    return true;
  } catch (error) {
    if (error instanceof MonitorError) throw error;
    throw new MonitorError("PUSH_NETWORK_ERROR");
  }
}

export async function authorized(request, env) {
  const value = request.headers.get("Authorization") || "";
  const candidate = value.startsWith("Bearer ") ? value.slice(7) : "";
  if (!env.MONITOR_API_KEY || !/^[a-f0-9]{64}$/.test(candidate)) return false;
  const bytes = new TextEncoder();
  const algorithm = { name: "HMAC", hash: "SHA-256" };
  const expectedKey = await crypto.subtle.importKey("raw", bytes.encode(env.MONITOR_API_KEY), algorithm, false, ["sign"]);
  const candidateKey = await crypto.subtle.importKey("raw", bytes.encode(candidate), algorithm, false, ["verify"]);
  const message = bytes.encode("qft-electricity-monitor/read-and-run");
  const signature = await crypto.subtle.sign("HMAC", expectedKey, message);
  return crypto.subtle.verify("HMAC", candidateKey, signature, message);
}

export async function runMonitor(env, config = {}, options = {}) {
  const now = Date.now();
  const test = Boolean(config.testCase);
  const date = beijingDate(now);
  const notify = config.notify !== false;
  if (!test && notify && !config.force) {
    const previous = await env.STATE.get("day:" + date, "json");
    if (previous?.query_ok && previous?.push_accepted) return { ...previous, duplicate_skipped: true };
  }
  const state = { date, queried_at: new Date(now).toISOString(), source: "cloudflare",
    test, query_ok: false, push_accepted: false, threshold_yuan: 10 };
  const prefix = test ? "[测试] " : "";
  try {
    if (config.testCase === "expired") throw new MonitorError("AUTH_EXPIRED");
    if (config.testCase === "network") throw new MonitorError("QUERY_NETWORK_ERROR");
    const cents = config.testCase === "low" ? 999 : await queryBalance(env, options);
    state.query_ok = true;
    state.balance_yuan = cents / 100;
    state.below_threshold = cents < THRESHOLD_CENTS;
    if (notify) {
      const title = prefix + (state.below_threshold ? "全房通电费低余额提醒" : "全房通电费日报");
      const message = `${test ? "模拟数据，非真实余额。\n" : ""}电费余额：${(cents / 100).toFixed(2)} 元\n` +
        `查询日期：${date}（北京时间）\n` + (state.below_threshold ? "余额低于 10 元，请及时关注。" : "余额不低于 10 元。") + "\n来源：Cloudflare 主任务";
      state.push_accepted = await push(env, title, message, state.below_threshold ? 1 : 0, options);
    }
  } catch (error) {
    state.error_code = error instanceof MonitorError ? error.code : "INTERNAL_ERROR";
    if (config.notify === false && error.detail) state.error_detail = error.detail;
    if (notify && !state.query_ok) {
      try {
        state.push_accepted = await push(env, prefix + "全房通电费查询异常",
          `${test ? "故障模拟，非真实异常。\n" : ""}未能取得本次余额，不能视为余额正常。\n` +
          `原因：${state.error_code === "AUTH_EXPIRED" ? "登录凭据失效，需要更新" : "查询失败"}\n来源：Cloudflare 主任务`, 1, options);
      } catch { state.push_error = true; }
    }
  }
  if (test) {
    await env.STATE.put("test:last", JSON.stringify(state), { expirationTtl: 86400 });
  } else if (notify) {
    await env.STATE.put("latest", JSON.stringify(state), { expirationTtl: 90 * 86400 });
    await env.STATE.put("day:" + date, JSON.stringify(state), { expirationTtl: 90 * 86400 });
  }
  console.log(JSON.stringify({ event: "monitor_finished", date, test, query_ok: state.query_ok,
    push_accepted: state.push_accepted, error_code: state.error_code || null }));
  return state;
}

function json(value, status = 200) {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
}

async function probeTlsConnection() {
  const { connect } = await import("cloudflare:sockets");
  const socket = connect({ hostname: "qft.quanfangtongvip.com", port: 443 }, { secureTransport: "on" });
  socket.closed.catch(() => {});
  const timer = setTimeout(() => { socket.close().catch(() => {}); }, 12000);
  try {
    await socket.opened;
    const writer = socket.writable.getWriter();
    await writer.write(new TextEncoder().encode("HEAD / HTTP/1.1\r\nHost: qft.quanfangtongvip.com\r\nConnection: close\r\n\r\n"));
    writer.releaseLock();
    const reader = socket.readable.getReader();
    const { value, done } = await reader.read();
    reader.releaseLock();
    return { ok: !done, status_line: done ? "EOF" : new TextDecoder().decode(value).split("\r\n")[0] };
  } catch (error) {
    return { ok: false, error: String(error.message || "TLS probe failed").slice(0, 240) };
  } finally {
    clearTimeout(timer);
    await socket.close().catch(() => {});
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health" && request.method === "GET") return json({ service: "qft-electricity-monitor", ok: true });
    if (!(await authorized(request, env))) return json({ error: "unauthorized" }, 401);
    if (url.pathname === "/tcp-probe" && request.method === "GET") return json(await probeTlsConnection());
    if (url.pathname === "/status" && request.method === "GET") return json(await env.STATE.get("latest", "json") || { query_ok: false, reason: "not_run_yet" });
    if (url.pathname === "/run" && request.method === "POST") {
      let config;
      try { config = await boundedJson(request, 2048); } catch { return json({ error: "invalid_body" }, 400); }
      if (!config || typeof config !== "object" || Array.isArray(config) ||
          (config.testCase && !["low", "expired", "network"].includes(config.testCase))) return json({ error: "invalid_mode" }, 400);
      return json(await runMonitor(env, config));
    }
    return json({ error: "not_found" }, 404);
  },
  async scheduled(controller, env, ctx) {
    await runMonitor(env);
  },
};
