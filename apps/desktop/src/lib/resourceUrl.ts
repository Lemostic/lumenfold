import { convertFileSrc, isTauri } from "@tauri-apps/api/core";

/**
 * `lumen://` 自定义协议在**当前平台**上的源前缀。
 *
 * # 为什么不能写死一个
 *
 * wry 对自定义协议的处理分两种（见 tauri 的 `protocol::origin` 与
 * `scripts/core.js`）：
 *
 * * **Windows / Android**：`http://<协议名>.localhost/`。WebView2 不认自定义协议
 *   （<https://github.com/MicrosoftEdge/WebView2Feedback/issues/73>），wry 把它们
 *   改写成 http 源，再用 `WebResourceRequested` 按 `http://lumen.*` 拦下来，
 *   交给 handler 之前又还原成 `lumen://localhost/...`。
 * * **Linux / macOS**：`lumen://localhost/`。WebKitGTK / WKWebView 自己就有自定义
 *   协议处理器，wry 直接把 `lumen` 这个 scheme 注册进去，原样使用。
 *
 * 写死 Windows 那一种，Linux 上的每一张缩略图都会失败：WebKitGTK 把
 * `http://lumen.localhost/...` 当成一次真正的 HTTP 请求，去找一个不存在的主机，
 * 请求根本到不了 Rust，格子里就只剩一个「无法解码」占位，预览也永远是空的。
 * macOS 同理。
 *
 * 这里不自己判断平台，而是问 Tauri：`convertFileSrc` 就是它注入到 webview 里的、
 * 按平台给出正确形式的那个函数。
 */

/** 演示模式与 Node 测试里的占位源。那条路上没有宿主协议，不会真的去请求它。 */
const FALLBACK_ORIGIN = "http://lumen.localhost";

/**
 * 当前平台上宿主资源的源前缀，形如 `lumen://localhost` 或 `http://lumen.localhost`。
 *
 * 不缓存：这个值只是两次字符串拼接，而它在每张缩略图的地址里都要过一遍。
 * 缓存起来要留一个「测试用的重置口」，那比省下的那点开销更不划算。
 */
export function resourceOrigin(): string {
  if (typeof window === "undefined" || !isTauri()) return FALLBACK_ORIGIN;
  // `convertFileSrc("")` 给的是「源 + 一个空路径」，去掉结尾的斜杠就是源本身。
  return convertFileSrc("", "lumen").replace(/\/$/, "");
}

/**
 * 宿主资源路由的完整地址。
 *
 * @param kind 路由种类：`thumb` 缩略图、`full` 原图、`motion` 实况视频。
 * @param assetId 资产 id。
 * @param query 查询串，不带 `?`。
 */
export function resourceUrl(
  kind: "thumb" | "full" | "motion",
  assetId: string,
  query?: string,
): string {
  const url = `${resourceOrigin()}/${kind}/${encodeURIComponent(assetId)}`;
  return query ? `${url}?${query}` : url;
}

/**
 * 这个地址是不是宿主提供的资源，而不是演示图库的远程占位图。
 *
 * 演示资产的地址是 `https://picsum.photos/...`，宿主资源一律以当前平台的源开头。
 */
export function isResourceUrl(url: string): boolean {
  return url.startsWith(`${resourceOrigin()}/`);
}
