/**
 * 人脸定位头像的契约。
 *
 * # 为什么这个几何值得单独测
 *
 * 人物的封面是一整张照片，界面靠 `coverBox`（那张脸的归一化框）在浏览器里
 * 裁出人脸。裁错的表现是**头像里没有人**——一张合影缩到卡片大小之后，
 * 人脸可能只有十几个像素，肉眼几乎看不出裁偏了，但人物页就废了。
 *
 * # 两套百分比基准不同，混了就错
 *
 * 图片的**尺寸**按容器短边算像素值（`extent`），而 `translate` 的百分比
 * 基准是**元素自身**。所以这里的每个断言都在钉住"哪个数字属于哪个坐标系"。
 *
 * 跑法：pnpm --filter @lumenfold/desktop test:face-crop
 */
import assert from "node:assert/strict";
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

const { FaceCrop } = await server.ssrLoadModule("/src/components/FaceCrop.tsx");

const render = (props) =>
  renderToStaticMarkup(
    createElement(FaceCrop, {
      src: "http://lumen.localhost/thumb/abc?w=384",
      size: 168,
      aspect: 1.5,
      ...props,
    }),
  );

/** 从 SSR 输出里取一段 `style="..."`。 */
function styleOf(html) {
  const match = html.match(/style="([^"]*)"/);
  assert.ok(match, `没有找到 style：${html}`);
  return match[1];
}

/* 1. 没有框时不猜位置：退化成普通的 cover 显示。 */
{
  const html = render({ box: null });
  assert.ok(html.includes("object-cover"), "没框时应该退化成 object-cover");
  assert.ok(!html.includes("translate"), "没框时不该有任何平移");
  assert.ok(!html.includes("position:absolute"), "没框时不该绝对定位");
}

/* 2. 竖向脸（h ≥ w）按高度定尺寸，横向脸按宽度定尺寸；
      另一维按照片的宽高比算出来——两维都有确切像素值，clamp 才成立。 */
{
  const size = 168;
  const aspect = 1.5;
  // 竖向：extent = 0.62/0.5*168 = 208.32 → 高 208.32、宽 208.32*1.5
  const tall = styleOf(render({ box: [0.3, 0.2, 0.2, 0.5], size, aspect }));
  assert.match(tall, /width:312\.48px/, `竖向脸的宽应该按宽高比算出：${tall}`);
  assert.match(tall, /height:208\.32px/, `竖向脸应该按高度定尺寸：${tall}`);

  // 横向：extent 同样是 208.32，但这次是宽度 → 高 208.32/1.5
  const wide = styleOf(render({ box: [0.2, 0.3, 0.5, 0.2], size, aspect }));
  assert.match(wide, /width:208\.32px/, `横向脸应该按宽度定尺寸：${wide}`);
  assert.match(wide, /height:138\.88px/, `横向脸的高应该按宽高比算出：${wide}`);
}

/* 3. 脸的中心尽量落在容器中心，且图片始终盖满容器。
      定位是交给浏览器求值的表达式：`50%` 是容器中心，`100% - 图片宽`
      是覆盖约束的下界。两者都必须在表达式里出现。 */
{
  const box = [0.4, 0.1, 0.2, 0.4]; // 中心 (0.5, 0.3)
  const style = styleOf(render({ box }));
  assert.match(style, /left:min\(0px, max\(calc\(100%/, `缺少水平覆盖约束：${style}`);
  assert.match(style, /top:min\(0px, max\(calc\(100%/, `缺少垂直覆盖约束：${style}`);
  assert.match(style, /calc\(50% - [\d.]+px\)/, `缺少「脸中心对齐容器中心」的项：${style}`);
  assert.match(style, /max-width:none/, `没有覆盖 preflight 的 max-width：${style}`);
}

/* 4. 对齐项用的是**脸中心 × 图片尺寸**：脸中心 0.7、图片宽 260.4 →
      对齐项必须是 182.28px。写错坐标系时这里会立刻变成别的数。 */
{
  const size = 168;
  const aspect = 2;
  const box = [0.6, 0.1, 0.2, 0.4]; // 竖向脸，中心 x = 0.7
  const style = styleOf(render({ box, size, aspect }));
  const height = Number(style.match(/height:([\d.]+)px/)?.[1]);
  const expectedHeight = (0.62 / 0.4) * size; // 260.4
  assert.ok(Math.abs(height - expectedHeight) < 0.5, `图片高度错：${style}`);
  const expectedAlign = (0.7 * expectedHeight * aspect).toFixed(2); // 364.56
  assert.ok(
    style.includes(`calc(50% - ${expectedAlign}px)`),
    `水平对齐项应该是 ${expectedAlign}px：${style}`,
  );
}

/* 5. 放大倍数夹在 [1, 4]：
     极小框（误检）不放大到失真，整图大小的框也不缩小到画面之外。 */
{
  const tiny = styleOf(render({ box: [0.5, 0.5, 0.001, 0.001] }));
  const tinyHeight = Number(tiny.match(/height:([\d.]+)px/)?.[1]);
  assert.equal(tinyHeight, 4 * 168, `极小框应该被夹在 4 倍：${tiny}`);

  const huge = styleOf(render({ box: [0.0, 0.0, 1.0, 1.0] }));
  const hugeHeight = Number(huge.match(/height:([\d.]+)px/)?.[1]);
  assert.equal(hugeHeight, 1 * 168, `整图大小的框不该小于 1 倍：${huge}`);

  // 横向脸（w > h）由宽度定尺寸：2:1 的图，宽 260.4 时高 130.2。
  const wide = styleOf(render({ box: [0.1, 0.1, 0.4, 0.3], aspect: 2 }));
  assert.match(wide, /width:260\.40px/, `横向脸应该按宽度定尺寸：${wide}`);
  assert.match(wide, /height:130\.20px/, `另一维应该按宽高比算出：${wide}`);
}

await server.close();
console.log("face crop geometry contract passed");
