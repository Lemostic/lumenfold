/**
 * justified 行布局。
 *
 * 一行里的照片**正好铺满容器宽度**：行高由这一行的照片比例之和决定，
 * 而不是反过来固定行高去凑宽度。
 *
 * 之前是后者——行高锁死、列宽浮动，于是每行右端都会剩下一段宽度不一的空隙。
 * 实测一行能空出四分之一的宽度，满屏看下来右边是一道参差不齐的豁口，
 * 而照片浏览器的观感恰恰是右边那条线必须笔直。改成「宽度铺满、行高围着
 * 目标浮动」之后，右端对齐，行的疏密由照片本身的构图决定。
 *
 * 代价是行高不再逐行相同。密度滑块给的是**目标行高**，实际行高落在一个
 * 区间里（目标的 0.62 到 1.6 倍）。行高全部可以事先算出来，虚拟滚动因此
 * 仍然是纯算术定位，不需要逐行测量 DOM。
 */

/** 目标行高的下界。再矮，一行会退化成一条窄条。 */
const MIN_RATIO = 0.62;
/** 目标行高的上界。再高，一张竖图就能吃掉半屏。 */
const MAX_RATIO = 1.6;

/** 尺寸缺失时的占位比例，只影响格子大小，不冒充真实尺寸。 */
const PLACEHOLDER_ASPECT = 3 / 2;

export interface JustifyMeasure {
  width: number;
  height: number;
}

export interface JustifyRow<T> {
  cells: Array<{ data: T; width: number; height: number }>;
  /** 行的总宽。正常情况下正好等于容器宽度；末行可能留一段空白。 */
  width: number;
  /** 这一行的行高。逐行可能不同。 */
  height: number;
  /** 行的稳定标识。虚拟列表靠它认出「这一行还是那一行」。 */
  key: string;
}

/**
 * 把有序条目切成若干行。
 * @param measure 从条目取出原始宽高。列表元素通常就是 { width, height }，
 *   但真实资产可能缺尺寸，需要在测量时决定占位比例，所以 measure 单独传入。
 */
export function justifyRows<T>(
  items: readonly T[],
  measure: (item: T) => JustifyMeasure,
  containerWidth: number,
  targetHeight: number,
  gap: number,
): JustifyRow<T>[] {
  if (items.length === 0 || containerWidth <= 0) return [];

  const minHeight = targetHeight * MIN_RATIO;
  const maxHeight = targetHeight * MAX_RATIO;
  /**
   * 铺满时留半像素。
   *
   * 行宽是「照片宽 + 间距」除出来的，除不尽时的舍入误差可能把最右边那张
   * 顶出容器一两个像素——那就是一个横向滚动条，出现在一个本该没有滚动条的
   * 视图里，半像素的代价太大。
   */
  const available = containerWidth - 0.5;

  const rows: JustifyRow<T>[] = [];
  let start = 0;

  while (start < items.length) {
    /**
     * 逐个把照片试进这一行，算出「这一行铺满容器时有多高」。
     *
     * 行高随照片变多而单调下降，所以候选是一串递减的高度：
     * 先跳过高于上限的（说明还要再塞几张），在区间里挑最接近目标的那个，
     * 一旦低于下限就收手（再塞只会更矮）。
     */
    let sumAspect = 0;
    let probe = start;
    let first = { count: 0, height: 0 };
    let tallest = { count: 0, height: 0 };
    let best = { count: 0, height: 0, deviation: Number.POSITIVE_INFINITY };

    while (probe < items.length) {
      const item = items[probe];
      if (item === undefined) break;
      const { width, height } = measure(item);
      const aspect = width > 0 && height > 0 ? width / height : PLACEHOLDER_ASPECT;
      const count = probe - start + 1;
      sumAspect += aspect;
      const rowHeight = (available - (count - 1) * gap) / sumAspect;

      if (count === 1) first = { count, height: rowHeight };
      if (rowHeight < minHeight) break;

      tallest = { count, height: rowHeight };
      if (rowHeight <= maxHeight) {
        const deviation = Math.abs(rowHeight - targetHeight);
        if (deviation < best.deviation) best = { count, height: rowHeight, deviation };
      }
      probe += 1;
    }

    let count: number;
    let height: number;
    if (best.count > 0) {
      count = best.count;
      height = best.height;
    } else if (tallest.count > 0) {
      /**
       * 怎么排都太高——通常是一行只剩下一两张。
       *
       * 这时行高压到上限（目标的 1.6 倍），右端留一段空白。压回目标高度
       * 会让空白大出一倍：照片缩小的同时缺口按比例变大，两头都不讨好。
       * 宁可最后一行大一点，也不要在一行照片旁边留出半个屏幕的空地。
       */
      count = tallest.count;
      height = Math.min(tallest.height, maxHeight);
    } else {
      // 第一张就比下限还矮（极宽的横幅）：按它自己的比例排，正好铺满宽度。
      count = 1;
      height = first.height;
    }

    const cells: JustifyRow<T>["cells"] = [];
    let total = 0;
    for (let i = 0; i < count; i += 1) {
      const item = items[start + i];
      if (item === undefined) break;
      const measured = measure(item);
      const aspect =
        measured.width > 0 && measured.height > 0
          ? measured.width / measured.height
          : PLACEHOLDER_ASPECT;
      const cellWidth = aspect * height;
      cells.push({ data: item, width: cellWidth, height });
      total += cellWidth;
    }

    rows.push({
      cells,
      width: total + gap * (count - 1),
      height,
      key: `row-${start}`,
    });
    start += count;
  }

  return rows;
}
