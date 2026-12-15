/**
 * 二维码内容能否作为待核验链接送检（纯字符串逻辑，不依赖解码库）
 * 首页入口与测试都用它；解码库本身只在选图之后才加载。
 */
export type QrUrlResult =
  | { ok: true; url: string; host: string }
  | { ok: false; reason: "empty" | "not-web-link" | "unresolvable" };

/**
 * 只接受 http/https 与「长得像域名」的内容；微信、Wi-Fi、纯文字等其它二维码如实说明不能送检。
 * 这里不做任何安全判断：链接是否允许访问由服务端链接检测的访问边界决定。
 */
export function qrContentToUrl(content: string): QrUrlResult {
  const trimmed = content.trim();
  if (trimmed.length === 0) return { ok: false, reason: "empty" };
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, reason: "unresolvable" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { ok: false, reason: "not-web-link" };
  // 与首页输入框同一口径：必须是一个带点的域名，不接受 localhost / 单标签主机；也不接受带账号密码的链接
  if (!parsed.hostname.includes(".") || parsed.username || parsed.password) return { ok: false, reason: "not-web-link" };
  return { ok: true, url: parsed.href, host: parsed.hostname };
}
