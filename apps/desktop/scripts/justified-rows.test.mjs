/**
 * justified 排版的契约。
 *
 * 这一层的规则只有一句话：**每一行正好铺满容器宽度**，右端不留参差不齐的豁口。
 * 之前是反过来做的——行高锁死、列宽浮动，于是每行右端都剩一段宽度不一的空隙，
 * 满屏看下来是一道锯齿。这条规则以前只能靠肉眼看图，改动之后没有任何东西挡着
 * 它退化，所以值得被直接断言。
 *
 * 跑法：pnpm --filter @lumenfold/desktop test:justified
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

const WIDTH = 900;
const TARGET = 200;
const GAP = 3;

/** 一批常见比例的照片：横图、竖图、方图、全景。 */
const ASPECTS = [
  1.5, 0.667, 1.0, 1.333, 1.5, 0.75, 1.778, 1.0, 0.8, 1.5, 1.25, 1.0, 2.0, 0.667, 1.5, 1.333,
  1.0, 1.5, 0.667, 1.25, 1.778, 1.5, 1.0, 0.75, 1.333, 1.5, 2.0, 0.667, 1.5, 1.0,
];

const items = ASPECTS.map((aspect, index) => ({
  id: `asset-${index}`,
  width: Math.round(3000 * aspect),
  height: 3000,
}));

const measure = (item) => ({ width: item.width, height: item.height });

try {
  const { justifyRows } = await server.ssrLoadModule("/src/lib/justified.ts");

  const rows = justifyRows(items, measure, WIDTH, TARGET, GAP);

  // 一张照片都不能丢，也不能重复。
  assert.equal(
    rows.reduce((sum, row) => sum + row.cells.length, 0),
    items.length,
    "行里照片的总数对不上",
  );
  assert.deepEqual(
    rows.flatMap((row) => row.cells.map((cell) => cell.data.id)),
    items.map((item) => item.id),
    "照片的先后顺序变了",
  );

  // 除最后一行外，每一行都正好铺满容器宽度。
  rows.forEach((row, index) => {
    const isLast = index === rows.length - 1;
    if (!isLast) {
      assert.ok(
        Math.abs(row.width - WIDTH) <= 1,
        `第 ${index} 行宽 ${row.width}，没有铺满 ${WIDTH}`,
      );
    } else {
      assert.ok(row.width <= WIDTH, `最后一行宽 ${row.width}，超出了容器 ${WIDTH}`);
    }

    // 行内的宽度加起来，加上间距，正好等于这一行的宽度。
    const summed =
      row.cells.reduce((sum, cell) => sum + cell.width, 0) + GAP * (row.cells.length - 1);
    assert.ok(Math.abs(summed - row.width) <= 1, `第 ${index} 行内部宽度对不上`);

    // 行高落在目标值周围的区间里：一行太矮会退化成窄条，太高会吃掉半屏。
    assert.ok(
      row.height >= TARGET * 0.62 - 1 && row.height <= TARGET * 1.6 + 1,
      `第 ${index} 行高 ${row.height}，超出了允许的区间`,
    );

    // 一行里的格子高度一样，宽度按各自的比例给。
    for (const cell of row.cells) {
      assert.ok(Math.abs(cell.height - row.height) <= 0.01, `第 ${index} 行里有格子高度不一致`);
      const aspect = cell.data.width / cell.data.height;
      assert.ok(
        Math.abs(cell.width / cell.height - aspect) < 0.001,
        `第 ${index} 行里有一格被拉变形了`,
      );
    }
  });

  // 末行只剩一张时，不能让它吃掉半屏。
  const single = justifyRows([items[0]], measure, WIDTH, TARGET, GAP);
  assert.equal(single.length, 1);
  assert.ok(
    single[0].height <= TARGET * 1.6 + 1,
    `单张的末行高 ${single[0].height}，太高了`,
  );

  // 尺寸缺失时退回 3:2 占位比例，只影响格子大小，不冒充真实尺寸。
  const unknown = justifyRows([{ width: 0, height: 0 }], measure, WIDTH, TARGET, GAP);
  assert.equal(unknown.length, 1);
  assert.ok(unknown[0].cells[0].width > 0 && unknown[0].cells[0].height > 0);

  // 空输入与零宽容器都返回空，不抛错。
  assert.deepEqual(justifyRows([], measure, WIDTH, TARGET, GAP), []);
  assert.deepEqual(justifyRows(items, measure, 0, TARGET, GAP), []);

  console.log("justified 行布局契约通过");
} finally {
  await server.close();
}
