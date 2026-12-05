import test from "node:test";
import assert from "node:assert/strict";
import { amountCents, queryBalance, runMonitor, authorized, beijingDate, parseHttpBytes } from "../worker.mjs";

function fixture() {
  const values = new Map();
  return { QFT_TOKEN: "fixture-only", PUSHOVER_APP_TOKEN: "fixture-only", PUSHOVER_USER_KEY: "fixture-only",
    MONITOR_API_KEY: "a".repeat(64), STATE: {
      async get(key) { return values.has(key) ? JSON.parse(values.get(key)) : null; },
      async put(key, value) { values.set(key, value); },
    } };
}

test("threshold preserves zero and rejects missing or malformed values", () => {
  assert.equal(amountCents(0), 0);
  assert.equal(amountCents("9.99"), 999);
  assert.equal(amountCents(10), 1000);
  for (const value of [null, undefined, "", true, "9.999", "NaN"]) assert.throws(() => amountCents(value));
});

test("Beijing date changes correctly at UTC 16:00", () => {
  assert.equal(beijingDate(Date.parse("2026-11-04T16:00:00Z")), "2026-11-05");
});

test("expired credentials cannot become a normal or zero balance", async () => {
  let count = 0;
  await assert.rejects(queryBalance(fixture(), { fetcher: async () => {
    count++; return Response.json({ code: 401 });
  }, sleeper: async () => {} }), /AUTH_EXPIRED/);
  assert.equal(count, 1);
});

test("transient query error retries, then accepts a valid balance", async () => {
  let count = 0;
  assert.equal(await queryBalance(fixture(), { fetcher: async () => {
    count++;
    if (count < 3) throw new Error("fixture network failure");
    return Response.json({ code: 200, data: [{ deviceType: 2, surplusAmount: 199 }] });
  }, sleeper: async () => {} }), 19900);
  assert.equal(count, 3);
});

test("simulated low balance uses high priority without replacing live state", async () => {
  const env = fixture();
  let priority;
  const result = await runMonitor(env, { testCase: "low" }, { fetcher: async (url, init) => {
    assert.equal(url, "https://api.pushover.net/1/messages.json");
    priority = init.body.get("priority");
    assert.match(init.body.get("title"), /测试/);
    return Response.json({ status: 1 });
  } });
  assert.equal(result.below_threshold, true);
  assert.equal(priority, "1");
  assert.equal(await env.STATE.get("latest"), null);
});

test("a successful query with rejected push is not reported as notified", async () => {
  const env = fixture();
  const result = await runMonitor(env, { force: true }, { fetcher: async url => url.includes("quanfangtong")
    ? Response.json({ code: 200, data: [{ deviceType: 2, surplusAmount: 10 }] }) : Response.json({ status: 0 }) });
  assert.equal(result.query_ok, true);
  assert.equal(result.below_threshold, false);
  assert.equal(result.push_accepted, false);
  assert.equal(result.error_code, "PUSH_REJECTED");
});

test("private endpoints require the exact bearer secret", async () => {
  const env = fixture();
  assert.equal(await authorized(new Request("https://test/status"), env), false);
  assert.equal(await authorized(new Request("https://test/status", { headers: { Authorization: "Bearer " + "b".repeat(64) } }), env), false);
  assert.equal(await authorized(new Request("https://test/status", { headers: { Authorization: "Bearer " + env.MONITOR_API_KEY } }), env), true);
});

test("TLS HTTP parser handles chunked JSON and rejects truncated balances", () => {
  const raw = new TextEncoder().encode('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n7\r\n{"a":1}\r\n0\r\n\r\n');
  const parsed = parseHttpBytes(raw);
  assert.equal(parsed.status, 200);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(parsed.body)), { a: 1 });
  assert.throws(() => parseHttpBytes(new TextEncoder().encode('HTTP/1.1 200 OK\r\nContent-Length: 99\r\n\r\n{}')), /TCP_INCOMPLETE_RESPONSE/);
});

for (const [name, response, error] of [
  ["upgrade is not auth expiry", {code:300, message:"电表已进行升级，请更新APP版本后再使用。"}, /METER_UPGRADE_REQUIRED/],
  ["generic business error is not auth expiry", {code:300, message:"未查询到相关设备"}, /UPSTREAM_API_300/],
  ["empty meters", {code:200, data:[]}, /ELECTRICITY_METER_NOT_FOUND/],
  ["ambiguous meters", {code:200, data:[{deviceType:2,surplusAmount:1},{deviceType:2,surplusAmount:2}]}, /AMBIGUOUS_ELECTRICITY_METERS/],
  ["missing amount", {code:200, data:[{deviceType:2}]}, /INVALID_BALANCE/],
]) test(name, async () => {
  await assert.rejects(queryBalance(fixture(), {fetcher: async () => Response.json(response), sleeper: async () => {}}), error);
});
test("new endpoint selects only the unique electricity meter and preserves zero", async () => {
  const cents = await queryBalance(fixture(), {fetcher: async url => {
    assert.equal(url, "https://qft.quanfangtongvip.com/api/wechat/smart/device/detail?deviceType=2");
    return Response.json({code:200, data:[{deviceType:1,surplusAmount:999},{deviceType:2,surplusAmount:0}]});
  }});
  assert.equal(cents, 0);
});
test("silent real verification never pushes or replaces normal state", async () => {
  const env=fixture(); let calls=0;
  const r=await runMonitor(env,{notify:false},{fetcher:async url=>{
    calls++; assert.ok(url.includes("/smart/device/detail?deviceType=2"));
    return Response.json({code:200,data:[{deviceType:2,surplusAmount:153.58}]});
  }});
  assert.equal(r.query_ok,true); assert.equal(r.balance_yuan,153.58);
  assert.equal(r.push_accepted,false); assert.equal(calls,1); assert.equal(await env.STATE.get("latest"),null);
});
