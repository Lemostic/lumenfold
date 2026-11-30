/**
 * 大图预览的「缩略图 → 原图」渐进刷新契约。
 *
 * 这一层以前是两层 `<img>` 交叉淡入：缩略图靠 `max-w-full max-h-full` 画，
 * 而那两条只是**上限**，于是 480 像素宽的缩略图缩在盒子中间，原图再一步涨到
 * 满盒——用户看到的就是「照片从小变大」。现在缩略图必须铺满整个盒子，原图像素
 * 从上往下逐行盖上去，几何全程不动。
 *
 * 跑法：pnpm --filter @lumenfold/desktop test:lightbox-preview
 */
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const server = await createServer({
  appType: "custom",
  configFile: false,
  root: fileURLToPath(new URL("..", import.meta.url)),
  server: { middlewareMode: true },
});

try {
  const { Lightbox } = await server.ssrLoadModule("/src/components/Lightbox.tsx");
  const view = await server.ssrLoadModule("/src/lib/imageView.ts");
  const asset = {
    id: "progressive-preview",
    path: "C:/photos/progressive-preview.jpg",
    fileName: "progressive-preview.jpg",
    width: 2400,
    height: 1600,
    bytes: 1_000_000,
    takenAt: null,
    rating: 0,
    flagged: false,
    orientation: "landscape",
    tags: 0,
    thumbUrl: "http://lumen.localhost/thumb/progressive-preview?w=384",
  };

  const markup = renderToStaticMarkup(
    createElement(Lightbox, {
      asset,
      prev: null,
      next: null,
      onClose() {},
      onPrev() {},
      onNext() {},
    }),
  );

  // 1. 缩略图层还在，而且必须是**铺满**而不是按固有尺寸缩在中间。
  const preview = markup.match(/<img[^>]*data-lightbox-layer="preview"[^>]*>/)?.[0] ?? "";
  assert.match(preview, /src="http:\/\/lumen\.localhost\/thumb\/progressive-preview\?w=384"/,
    "the first lightbox frame must render the already-available thumbnail");
  assert.match(preview, /h-full w-full/,
    "the thumbnail must fill the canvas box; max-w/max-h would draw it at its own 384px size");
  assert.doesNotMatch(preview, /max-w-full|max-h-full|w-auto|h-auto/,
    "max-w/max-h only caps: the thumbnail would sit small in the middle and the original would grow over it");

  // 2. 原图层仍然在背后加载，但不再靠淡入上屏。
  const original = markup.match(/<img[^>]*data-lightbox-layer="original"[^>]*>/)?.[0] ?? "";
  assert.match(original, /src="http:\/\/lumen\.localhost\/full\/progressive-preview"/,
    "the original image must start loading behind the thumbnail");
  assert.match(original, /data-lightbox-original-ready="false"/,
    "the initial frame must keep the thumbnail visible until the original is decoded");
  assert.match(original, /opacity:0/,
    "the original stays transparent until it has been revealed row by row");

  // 3. 首帧没有画布：画布只在「原图已解码、还没刷完」的时候存在。
  assert.doesNotMatch(markup, /data-lightbox-layer="reveal"/,
    "no reveal canvas before the original has decoded");

  // 逐行刷新的节奏本身。
  assert.equal(view.REVEAL_DURATION_MS, 260);
  assert.equal(view.REVEAL_BAND_PX, 8);
  // 一屏高的画布按 8 设备像素一行切。
  assert.equal(view.revealBandCount(900), 113);
  assert.equal(view.revealBandCount(0), 1, "an unknown height still needs one band so callers need no special case");
  // 时间推进 → 已刷行数单调不减，且永远不会超过总数。
  const total = view.revealBandCount(900);
  let previous = 0;
  for (let ms = 0; ms <= view.REVEAL_DURATION_MS + 40; ms += 5) {
    const bands = view.revealedBands(ms, total);
    assert.ok(bands >= previous, "revealed bands must never go backwards");
    assert.ok(bands >= 0 && bands <= total, `revealed ${bands} out of range`);
    previous = bands;
  }
  assert.equal(view.revealedBands(0, total), 0, "nothing is drawn on the very first frame");
  assert.equal(view.revealedBands(view.REVEAL_DURATION_MS, total), total, "the last band must actually arrive");
  assert.equal(view.revealedBands(999_999, total), total);
  assert.equal(view.revealedBands(10, 0), 0, "a zero-band canvas is fully revealed by definition");
  assert.equal(view.revealedBands(10, 5, 0), 5, "a zero-length animation jumps straight to the end");
} finally {
  await server.close();
}

console.log("lightbox progressive preview contract passed");
