/**
 * 大图预览的尺寸 / 缩放契约。
 *
 * 这一层以前散在 Lightbox 的 JSX 里，靠 `object-fit: contain` 和「旋转时对调
 * max-width/max-height」完成，两处都会把大图算错。改成显式像素盒子之后，正确性
 * 就落在这些纯函数上，所以它们值得被直接断言，而不是只靠肉眼看图。
 *
 * 跑法：pnpm --filter @lumenfold/desktop test:lightbox-fit
 */
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const server = await createServer({
  appType: "custom",
  configFile: false,
  root: fileURLToPath(new URL("..", import.meta.url)),
  server: { middlewareMode: true },
});

const STAGE = { w: 1600, h: 900 };

try {
  const view = await server.ssrLoadModule("/src/lib/imageView.ts");

  // 宽高比不变：无论适应还是放大多少倍，画出来的盒子都保持原图比例。
  for (const natural of [
    { w: 12000, h: 8000 }, // 大图
    { w: 4000, h: 6000 }, // 竖图
    { w: 1200, h: 400 }, // 全景
  ]) {
    const fit = view.fitScale(natural, STAGE);
    const box = view.boxSize(natural, fit, view.MIN_ZOOM);
    const sourceRatio = natural.w / natural.h;
    const boxRatio = box.w / box.h;
    assert.ok(
      Math.abs(boxRatio - sourceRatio) / sourceRatio < 0.005,
      `${natural.w}x${natural.h} 适应后比例漂了：${boxRatio} vs ${sourceRatio}`,
    );
    assert.ok(box.w <= STAGE.w + 1 && box.h <= STAGE.h + 1, `${natural.w}x${natural.h} 没有完整放进窗口`);
  }

  // 按宽或高里更紧的那一条取最大占比：3:2 放进 16:9 窗口是高度说了算，
  // 竖图仍然高度说了算，全景图才轮到宽度说了算。
  assert.deepEqual(view.boxSize({ w: 12000, h: 8000 }, view.fitScale({ w: 12000, h: 8000 }, STAGE), 1), {
    w: 1350,
    h: 900,
  });
  assert.deepEqual(view.boxSize({ w: 4000, h: 6000 }, view.fitScale({ w: 4000, h: 6000 }, STAGE), 1), {
    w: 600,
    h: 900,
  });
  assert.deepEqual(view.boxSize({ w: 12000, h: 1200 }, view.fitScale({ w: 12000, h: 1200 }, STAGE), 1), {
    w: 1600,
    h: 160,
  });

  // 尺寸还不可知时不猜：没有可用空间就返回 1，由调用方决定不渲染。
  assert.equal(view.fitScale({ w: 12000, h: 8000 }, { w: 0, h: 0 }), 1);
  assert.equal(view.fitScale({ w: 0, h: 0 }, STAGE), 1);
  // 比窗口小的照片不放大，超过原始像素只会变糊。
  assert.equal(view.fitScale({ w: 400, h: 300 }, STAGE), 1);

  // 旋转换边：90°/270° 用换过边的可用空间去算，否则会按旋转前的比例画再被裁掉。
  assert.equal(view.swapsAxes(90), true);
  assert.equal(view.swapsAxes(270), true);
  assert.equal(view.swapsAxes(180), false);
  assert.equal(view.swapsAxes(-90), true);
  const natural = { w: 12000, h: 8000 };
  const rotatedFit = view.fitScale(natural, { w: STAGE.h, h: STAGE.w });
  const rotatedBox = view.boxSize(natural, rotatedFit, 1);
  assert.ok(rotatedBox.h <= STAGE.w + 1 && rotatedBox.w <= STAGE.h + 1, "旋转 90° 后没有完整放进窗口");
  assert.equal(view.visualBounds(rotatedBox, true).w, rotatedBox.h, "旋转后可视宽高应当互换");

  // 自由缩放有上下限，且适应窗口永远是 1 倍这个基准。
  assert.equal(view.MIN_ZOOM, 1);
  let state = view.IDLE_VIEW;
  for (let i = 0; i < 40; i += 1) state = view.stepZoom(state, view.ZOOM_STEP);
  assert.equal(state.zoom, view.MAX_ZOOM, "连续放大应当停在上限而不是无限增长");
  for (let i = 0; i < 80; i += 1) state = view.stepZoom(state, 1 / view.ZOOM_STEP);
  assert.equal(state.zoom, view.MIN_ZOOM, "连续缩小应当停在适应窗口而不是把图缩没");
  // 连乘多轮之后倍率不漂。
  state = view.IDLE_VIEW;
  for (let i = 0; i < 10; i += 1) state = view.stepZoom(state, view.ZOOM_STEP);
  assert.equal(state.zoom, 4.05, "缩放倍率出现了浮点漂移");

  // 指针锚定：光标底下的内容保持不动。
  // 不变量是 (pointer - pan) / zoom：它就是光标底下那一块内容的坐标，
  // 缩放前后必须一模一样，否则画面会在指针下一路漂走。
  const pointer = { x: 400, y: -300 };
  const contentBefore = (pointer.x - view.IDLE_VIEW.pan.x) / view.IDLE_VIEW.zoom;
  // 以画面中心为锚（按钮/快捷键那条路）不产生平移。
  assert.deepEqual(view.stepZoom(view.IDLE_VIEW, view.ZOOM_STEP).pan, { x: 0, y: 0 }, "中心缩放不该平移");
  const first = view.zoomAtPointer(view.IDLE_VIEW, view.ZOOM_STEP, pointer);
  // 锚点在右上方，画面朝左下让位，光标底下那块才留在原地。
  assert.ok(first.pan.x < 0 && first.pan.y > 0, "锚点放大后画面应当朝光标的对侧让位");
  assert.ok(
    Math.abs((pointer.x - first.pan.x) / first.zoom - contentBefore) < 1e-9,
    "锚点公式没有锁住光标底下的内容",
  );
  const second = view.zoomAtPointer(first, view.ZOOM_STEP, pointer);
  assert.ok(
    Math.abs((pointer.x - second.pan.x) / second.zoom - contentBefore) < 1e-9,
    "第二次缩放之后锚点仍然没锁住",
  );
  let walked = view.IDLE_VIEW;
  for (let i = 0; i < 5; i += 1) walked = view.zoomAtPointer(walked, view.ZOOM_STEP, pointer);
  assert.ok(
    Math.abs((pointer.x - walked.pan.x) / walked.zoom - contentBefore) < 1e-9,
    "连滚五轮之后锚点漂了",
  );

  // 平移夹取：适应窗口时拖不动，放大之后也不会把图拖出视野。
  assert.deepEqual(view.clampPan({ zoom: 2, pan: { x: 9999, y: 9999 } }, view.panLimits({ w: 800, h: 400 }, STAGE)), {
    x: 0,
    y: 0,
  });
  const limits = view.panLimits({ w: 3200, h: 1800 }, STAGE);
  assert.deepEqual(limits, { x: 800, y: 450 });
  const clamped = view.clampPan({ zoom: 2, pan: { x: 5000, y: -5000 } }, limits);
  assert.deepEqual(clamped, { x: 800, y: -450 });

  // 双击在适应窗口与「看得清」之间来回。
  const detail = view.toggleDetailZoom(view.IDLE_VIEW, 0.13);
  assert.ok(detail.zoom > 7 && detail.zoom < 9, `大图双击应当跳到接近 1:1，实际 ${detail.zoom}`);
  assert.deepEqual(view.toggleDetailZoom(detail, 0.13), view.IDLE_VIEW, "再双击应当回到适应窗口");
  const smallDetail = view.toggleDetailZoom(view.IDLE_VIEW, 1);
  assert.equal(smallDetail.zoom, 2, "小图双击放大到 2 倍，而不是一步跳到原生尺寸");
} finally {
  await server.close();
}

console.log("lightbox fit / zoom contract passed");
