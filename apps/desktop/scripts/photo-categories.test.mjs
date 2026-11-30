/**
 * 「实况」和「动图」这两个类别的契约。
 *
 * # 跨进程的那一半最容易悄悄坏掉
 *
 * 侧栏点一下「实况」，前端发出去的是字符串 `live-photo`，宿主拿它去 `FILTERABLE_TAGS`
 * 里翻标记位。两边任何一边改了名字或位号，这个类别就变成「点了没反应」——不报错、
 * 不空列表，就是筛不出东西。所以这里把两份清单对着比。
 *
 * # 判定为什么是「同名视频在旁边」
 *
 * 实况在磁盘上是一对文件：`IMG_1234.HEIC` + `IMG_1234.MOV`（iCloud Photos 在 Windows
 * 上的真实布局）。本机抽样确认：目录里有 2963 段配对视频，12549 个 HEIC 里约一成
 * 是实况。HEIF 只是容器格式——从图库里抽的 300 个 HEIC 全部是 `heic` + `mif1`，
 * 一个实况都没有，所以「按 HEIF 认实况」召回率为零。
 *
 * 跑法：pnpm --filter @lumenfold/desktop test:categories
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const root = fileURLToPath(new URL("..", import.meta.url));
const server = await createServer({
  appType: "custom",
  configFile: false,
  root,
  server: { middlewareMode: true },
});

const TAG_ANIMATED = 1 << 0;
const TAG_SCREENSHOT = 1 << 1;
const TAG_RAW = 1 << 2;
const TAG_PANORAMA = 1 << 3;
const TAG_LIVE_PHOTO = 1 << 4;
const TAG_CLASSIFIED = 1 << 31;

try {
  const types = await server.ssrLoadModule("/src/lib/types.ts");
  const library = await server.ssrLoadModule("/src/state/library.ts");
  const { Lightbox } = await server.ssrLoadModule("/src/components/Lightbox.tsx");
  const { TileBadge } = await server.ssrLoadModule("/src/components/TileBadge.tsx");

  /* ---------------------------------------------- 类别位：前后端必须对得上 */

  assert.equal(types.TAG_LIVE_PHOTO, TAG_LIVE_PHOTO, "实况标记位");
  assert.equal(types.TAG_ANIMATED, TAG_ANIMATED, "动图标记位");
  assert.equal(types.TAG_CLASSIFIED, TAG_CLASSIFIED, "分类标记位");

  const rust = fs.readFileSync(
    fileURLToPath(new URL("../src-tauri/crates/lumenfold-index/src/lib.rs", import.meta.url)),
    "utf8",
  );
  // 从 Rust 源码里把 `("名字", TAG_XXX)` 那一段抠出来，和 TAG_META 对表。
  const block = rust.match(/pub const FILTERABLE_TAGS:[^=]*=\s*&\[([\s\S]*?)\];/);
  assert.ok(block, "在 lib.rs 里找不到 FILTERABLE_TAGS");
  const rustTags = [...block[1].matchAll(/\("([^"]+)",\s*TAG_([A-Z_]+)\)/g)].map((m) => m[1]);
  const rustBits = Object.fromEntries(
    [...rust.matchAll(/pub const TAG_([A-Z_]+): u32 = 1 << (\d+);/g)].map((m) => [m[1], 1 << Number(m[2])]),
  );
  assert.ok(rustTags.length >= 5, `只从 lib.rs 里抠到 ${rustTags.length} 个类别，解析可能失效了`);

  const uiTags = types.TAG_META.map((entry) => entry.id);
  assert.deepEqual(
    [...uiTags].sort(),
    [...rustTags].sort(),
    "界面上能点的类别和宿主认得的类别不是同一批：点下去会「没反应」而不是报错",
  );
  // 位号也要逐个对上。类别名到 Rust 常量名的映射写死在这儿：两边对不上时，
  // 筛选会按一个两边都没人认识的位去查，症状是「点一下没反应」。
  const RUST_CONSTANT = {
    "live-photo": "LIVE_PHOTO",
    animated: "ANIMATED",
    screenshot: "SCREENSHOT",
    raw: "RAW",
    panorama: "PANORAMA",
  };
  for (const entry of types.TAG_META) {
    const constant = RUST_CONSTANT[entry.id];
    assert.ok(constant, `${entry.id} 在这张对照表里没有对应的 Rust 常量名`);
    assert.equal(
      entry.bit,
      rustBits[constant],
      `${entry.id} 的位号两边不一致：前端 ${entry.bit}，Rust ${rustBits[constant]}`,
    );
  }

  // 界面上的两个名字必须真的存在，而且各自说清了自己是什么。
  const byId = Object.fromEntries(types.TAG_META.map((entry) => [entry.id, entry]));
  assert.equal(byId["live-photo"].label, "实况");
  assert.equal(byId["live-photo"].bit, TAG_LIVE_PHOTO);
  assert.match(byId["live-photo"].hint, /MOV/, "实况的说明必须讲清楚靠什么认出来");
  assert.equal(byId["animated"].label, "动图");
  assert.match(byId["animated"].hint, /GIF/, "动图已经收窄成特指 GIF，说明文字得跟上");

  /* ---------------------------------------------------------- 格子上的角标 */

  const badge = (tags) => renderToStaticMarkup(createElement(TileBadge, { asset: { tags } }));
  assert.match(badge(TAG_LIVE_PHOTO), /实况/);
  assert.match(badge(TAG_ANIMATED), /动图/);
  assert.doesNotMatch(badge(TAG_RAW), /实况|动图/, "RAW 不该带角标");
  assert.doesNotMatch(badge(TAG_LIVE_PHOTO | TAG_ANIMATED), /undefined|NaN/);
  assert.match(badge(TAG_LIVE_PHOTO | TAG_ANIMATED), /实况[\s\S]*动图/, "两个位都成立时两个都要显示");

  /* ------------------------------------------------------ 实况视频的地址 */

  const hostAsset = { id: "abc123", thumbUrl: "http://lumen.localhost/thumb/abc123?w=384" };
  assert.equal(
    library.motionUrlFor(hostAsset),
    "http://lumen.localhost/motion/abc123",
    "实况要走 motion 路由：full 会把视频重编码成图",
  );
  assert.equal(
    library.motionUrlFor({ id: "x", thumbUrl: "https://picsum.photos/id/x/384/256" }),
    null,
    "演示图库没有配对视频，返回 null 好让调用方不渲染播放器",
  );

  /* ------------------------------------ 大图预览：先刷清楚静态图，再动起来 */

  const asset = {
    id: "live-1",
    path: "C:/photos/live-1.HEIC",
    fileName: "live-1.HEIC",
    width: 3024,
    height: 4032,
    bytes: 2_000_000,
    takenAt: null,
    rating: 0,
    flagged: false,
    orientation: "portrait",
    tags: TAG_LIVE_PHOTO,
    thumbUrl: "http://lumen.localhost/thumb/live-1?w=384",
  };
  const markup = renderToStaticMarkup(
    createElement(Lightbox, { asset, prev: null, next: null, onClose() {}, onPrev() {}, onNext() {} }),
  );

  // 静态图那一套照旧：铺满盒面的缩略图层 + 背后加载的原图层。
  assert.match(markup, /data-lightbox-layer="preview"[^>]*h-full w-full/s);
  assert.match(markup, /data-lightbox-layer="original"[^>]*http:\/\/lumen\.localhost\/full\/live-1/);
  // 播放器在第一帧**不能**出现：那会儿画面还是糊的，让一张糊的图先动起来，
  // 用户分不清是「在动」还是「在加载」。
  assert.doesNotMatch(markup, /<video/, "原图还没刷清楚时不该出现播放器");
  assert.doesNotMatch(markup, /lumen\.localhost\/motion/, "首帧不该去请求实况视频");
} finally {
  await server.close();
}

console.log("photo category / live photo contract passed");
