import assert from "node:assert/strict";
import test from "node:test";
import { notificationText, sendWebhook, validateWebhookUrl } from "../src/lib/notifications";

const webhook = "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=example-test-key";

test("webhook URL is restricted to one official HTTPS endpoint and one key", () => {
  assert.equal(validateWebhookUrl(webhook), webhook);
  for (const invalid of [
    "http://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=example-test-key",
    "https://evil.example/cgi-bin/webhook/send?key=example-test-key",
    "https://qyapi.weixin.qq.com.evil.example/cgi-bin/webhook/send?key=example-test-key",
    "https://qyapi.weixin.qq.com:8443/cgi-bin/webhook/send?key=example-test-key",
    "https://username:password@qyapi.weixin.qq.com/cgi-bin/webhook/send?key=example-test-key",
    "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=example-test-key#fragment",
    "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=example-test-key&key=another-key",
    "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=example-test-key&url=https://evil.example",
    "https://qyapi.weixin.qq.com/cgi-bin/other?key=example-test-key",
    "https://127.0.0.1/cgi-bin/webhook/send?key=example-test-key",
    "not a URL",
  ]) assert.throws(() => validateWebhookUrl(invalid));
});

test("notification text removes control characters and has a bounded UTF-8 length", () => {
  assert.equal(notificationText("  正常\u0000消息\n第二行  "), "正常消息\n第二行");
  const bounded = notificationText("😀中文".repeat(2_000));
  assert.ok(Buffer.byteLength(bounded, "utf8") < 2_048);
  assert.ok(!bounded.includes("�"));
  assert.match(bounded, /已截断/);
  assert.throws(() => notificationText(" \u0000 "));
});

test("webhook sends text without redirects and requires an explicit success response", async () => {
  let calls = 0;
  const fetcher = (async (input, init) => {
    calls++;
    assert.equal(input, webhook);
    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "error");
    assert.ok(init?.signal instanceof AbortSignal);
    assert.deepEqual(JSON.parse(String(init?.body)), { msgtype: "text", text: { content: "IP 已更新" } });
    return Response.json({ errcode: 0, errmsg: "ok" });
  }) as typeof fetch;
  await sendWebhook(webhook, "IP 已更新", fetcher);
  assert.equal(calls, 1);
});

test("webhook rejects redirects, oversized payloads, malformed JSON and missing success", async () => {
  const failures = [
    new Response(null, { status: 302, headers: { location: "https://evil.example" } }),
    new Response("x".repeat(16_385)),
    new Response("not json"),
    Response.json({ success: true }),
    Response.json({ errcode: 60020, errmsg: "secret response detail" }),
  ];
  for (const response of failures) {
    await assert.rejects(sendWebhook(webhook, "test", (async () => response) as typeof fetch), (error: Error) => {
      assert.equal(error.message, "企业微信 Webhook 通知失败，请检查网络及机器人配置");
      assert.ok(!error.message.includes("example-test-key"));
      assert.ok(!error.message.includes("secret response detail"));
      return true;
    });
  }
});

test("webhook never returns raw transport errors containing key or credentials", async () => {
  await assert.rejects(sendWebhook(webhook, "test", (async () => {
    throw new Error(`failed URL ${webhook}, Cookie=private-value`);
  }) as typeof fetch), (error: Error) => {
    assert.ok(!error.message.includes("private-value"));
    assert.ok(!error.message.includes("example-test-key"));
    return true;
  });
});

test("invalid webhook configuration never starts a network request", async () => {
  let called = false;
  await assert.rejects(sendWebhook("https://evil.example", "test", (async () => {
    called = true;
    return Response.json({ errcode: 0 });
  }) as typeof fetch));
  assert.equal(called, false);
});
