/**
 * 宿主资源地址（`lumen://`）在各个平台上的形式。
 *
 * # 这条契约防的是什么
 *
 * wry 对自定义协议的处理分两种，**同一个 URL 形状只在一种平台上是对的**：
 *
 * * Windows / Android：`http://lumen.localhost/...`。WebView2 不认自定义协议，
 *   wry 把它改写成 http 源再用 `WebResourceRequested` 拦下来。
 * * Linux / macOS：`lumen://localhost/...`，交给 WebKitGTK / WKWebView 自带的
 *   自定义协议处理器。
 *
 * 前端一度把源写死成 Windows 那一种。结果是 Linux 上每一张缩略图都失败：
 * WebKitGTK 把它当成一次真正的 HTTP 请求，去找一个不存在的主机，请求连 Rust
 * 都到不了，格子里只剩一个「无法解码」占位，预览也永远是空的。
 *
 * 这类错误在浏览器里看不出来（演示图库用的是 picsum 的远程地址），也不会让
 * 任何测试变红——所以这里把两个平台的形状都钉住。
 *
 * 跑法：pnpm --filter @lumenfold/desktop test:resource-url
 */
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const root = fileURLToPath(new URL("..", import.meta.url));
const server = await createServer({
  appType: "custom",
  configFile: false,
  root,
  server: { middlewareMode: true },
});

/**
 * 模拟 Tauri 注入到 webview 里的 `convertFileSrc`。
 *
 * 真实实现见 tauri 的 `scripts/core.js`：按操作系统决定用哪一种源。
 */
function fakeWebview(osName) {
  globalThis.isTauri = true;
  globalThis.window = {
    __TAURI_INTERNALS__: {
      convertFileSrc(filePath, protocol = "asset") {
        const path = encodeURIComponent(filePath);
        return osName === "windows" || osName === "android"
          ? `http://${protocol}.localhost/${path}`
          : `${protocol}://localhost/${path}`;
      },
    },
  };
}

/**
 * 拿一份模块实例。
 *
 * 源是每次调用现算的（不缓存），所以切平台只需要换掉模拟的 webview，
 * 不用重新加载模块。
 */
function freshModule(path) {
  return server.ssrLoadModule(path);
}

try {
  /* ------------------------------------------------------------- Windows */

  fakeWebview("windows");
  let resourceUrl = await freshModule("/src/lib/resourceUrl.ts");
  let library = await freshModule("/src/state/library.ts");

  assert.equal(resourceUrl.resourceOrigin(), "http://lumen.localhost");
  assert.equal(
    resourceUrl.resourceUrl("thumb", "abc123", "w=256"),
    "http://lumen.localhost/thumb/abc123?w=256",
  );
  assert.equal(
    resourceUrl.resourceUrl("full", "abc123"),
    "http://lumen.localhost/full/abc123",
  );
  assert.equal(
    resourceUrl.resourceUrl("motion", "abc123"),
    "http://lumen.localhost/motion/abc123",
  );
  assert.equal(
    resourceUrl.isResourceUrl("http://lumen.localhost/thumb/abc123?w=256"),
    true,
  );
  assert.equal(
    resourceUrl.isResourceUrl("https://picsum.photos/seed/x/384/256"),
    false,
    "演示图库的远程占位图不是宿主资源",
  );

  /* --------------------------------------------------------------- Linux */

  fakeWebview("linux");
  resourceUrl = await freshModule("/src/lib/resourceUrl.ts");
  library = await freshModule("/src/state/library.ts");

  assert.equal(
    resourceUrl.resourceOrigin(),
    "lumen://localhost",
    "Linux 上必须是原生自定义协议，写成 http 源就再也到不了 Rust",
  );
  assert.equal(
    resourceUrl.resourceUrl("thumb", "abc123", "w=256"),
    "lumen://localhost/thumb/abc123?w=256",
  );
  assert.equal(
    resourceUrl.resourceUrl("full", "abc123"),
    "lumen://localhost/full/abc123",
  );
  assert.equal(
    resourceUrl.resourceUrl("motion", "abc123"),
    "lumen://localhost/motion/abc123",
  );
  assert.equal(
    resourceUrl.isResourceUrl("lumen://localhost/thumb/abc123?w=256"),
    true,
  );

  /* --------------------------------------------- 两个平台都要通的调用方 */

  for (const platform of ["windows", "linux"]) {
    fakeWebview(platform);
    const mod = await freshModule("/src/lib/resourceUrl.ts");
    const lib = await freshModule("/src/state/library.ts");

    const asset = {
      id: "abc123",
      thumbUrl: mod.resourceUrl("thumb", "abc123", "w=384"),
    };
    assert.equal(
      lib.originalUrlFor(asset),
      mod.resourceUrl("full", "abc123"),
      `${platform}：原图地址`,
    );
    assert.equal(
      lib.motionUrlFor(asset),
      mod.resourceUrl("motion", "abc123"),
      `${platform}：实况视频地址`,
    );

    // 演示资产没有协议路由：原图回退到缩略图，实况视频干脆没有。
    const demo = { id: "demo", thumbUrl: "https://picsum.photos/seed/x/384/256" };
    assert.equal(lib.originalUrlFor(demo), demo.thumbUrl, `${platform}：演示资产的原图`);
    assert.equal(lib.motionUrlFor(demo), null, `${platform}：演示资产没有实况视频`);
  }

  console.log("宿主资源地址的跨平台契约通过");
} finally {
  delete globalThis.window;
  delete globalThis.isTauri;
  await server.close();
}
