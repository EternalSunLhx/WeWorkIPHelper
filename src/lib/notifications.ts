import {createHash} from "node:crypto";

/** Notifications are deliberately limited to the official WeCom webhook endpoint. */
export function validateWebhookUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Webhook 地址格式不正确");
  }
  const keys = [...url.searchParams.keys()];
  const key = url.searchParams.get("key") ?? "";
  if (
    url.protocol !== "https:" ||
    url.hostname !== "qyapi.weixin.qq.com" ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== "" ||
    url.pathname !== "/cgi-bin/webhook/send" ||
    keys.length !== 1 || keys[0] !== "key" ||
    !/^[A-Za-z0-9_-]{8,160}$/.test(key)
  ) {
    throw new Error("只允许企业微信官方机器人 Webhook 地址");
  }
  return url.href;
}

/** Keep below WeCom's 2048-byte text limit without splitting UTF-8 characters. */
export function notificationText(message: string): string {
  const clean = message.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
  if (!clean) throw new Error("通知内容不能为空");
  let length = 0;
  let output = "";
  for (const char of clean) {
    const bytes = Buffer.byteLength(char, "utf8");
    if (length + bytes > 1900) return output + "\n…（已截断）";
    output += char;
    length += bytes;
  }
  return output;
}

export async function sendWebhook(
  value: string,
  message: string,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const url = validateWebhookUrl(value);
  const text = notificationText(message);
  return postWebhook(url, {msgtype:"text",text:{content:text}}, fetcher);
}

/** This accepts only a bounded PNG produced by the dedicated QR crop endpoint. */
export async function sendWebhookImage(value:string,image:Uint8Array,fetcher:typeof fetch=fetch):Promise<void>{
  const url=validateWebhookUrl(value);
  const bytes=Buffer.from(image);
  if(bytes.length<8||bytes.length>512*1024||!bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))throw new Error("二维码图片格式或大小不正确");
  return postWebhook(url,{msgtype:"image",image:{base64:bytes.toString("base64"),md5:createHash("md5").update(bytes).digest("hex")}},fetcher);
}

async function postWebhook(url:string,payload:unknown,fetcher:typeof fetch):Promise<void>{
  try {
    const response = await fetcher(url, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok || !response.body) throw new Error("rejected");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { value: chunk, done } = await reader.read();
        if (done) break;
        size += chunk.byteLength;
        if (size > 16_384) throw new Error("oversized");
        chunks.push(chunk);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    const acknowledgment: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!acknowledgment || typeof acknowledgment !== "object" || !("errcode" in acknowledgment) || acknowledgment.errcode !== 0) {
      throw new Error("rejected");
    }
  } catch {
    // Never echo response text, network errors, or the URL (which contains the key).
    throw new Error("企业微信 Webhook 通知失败，请检查网络及机器人配置");
  }
}
