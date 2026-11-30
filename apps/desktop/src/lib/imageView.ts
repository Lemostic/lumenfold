/**
 * 大图预览的「画多大、放在哪」这一层算术。
 *
 * # 为什么这些必须是纯函数，而不是 CSS
 *
 * 早先 Lightbox 把尺寸交给 `object-fit: contain`，再按旋转角度把 stage 的
 * `max-width` / `max-height` 对调。两处都会算错：
 *
 * - `object-fit` 依赖「图片元素 = 整个 stage」这个前提。用户一旦放大（任何
 *   `transform` 都会把 `<img>` 提升到独立合成层），WebView2 里的
 *   `object-fit` 就不再可靠，图会退回自然尺寸渲染——一张 12000×8000 的照片
 *   于是被画成 12000px 宽再被 stage 裁掉，表现为「大图展示不全」。
 * - 对调 max-width/max-height 只在纯旋转时成立；一旦和缩放叠加，放大倍率作用在
 *   已经被对调过的盒子上，算出来的上限和真实可视尺寸对不上。
 *
 * 所以这里改成：**显示尺寸由 JS 算出来，写成显式像素值**，两层图各自填进这个
 * 盒子。宽高比于是由算术保证的，不依赖任何浏览器实现细节。
 *
 * # 尺寸以「浏览器真正渲染出来的像素」为准
 *
 * `asset.width` / `asset.height` 来自索引，是文件里存的原始宽高。WebView2 渲染
 * `<img>` 时会应用 EXIF Orientation，所以手机竖拍照片（orientation 6/8）的真实
 * 可视宽高是**对调**的；宿主的缩略图走 jpeg-decoder / image crate，不应用 EXIF，
 * 于是缩略图的比例和原图的可视比例也可能不一致。
 *
 * 布局因此优先用解码出来的 `naturalWidth` / `naturalHeight`，索引尺寸只作为
 * 首帧（还没解码完）的估计值。
 */

/** 用户缩放的下限：1 = 恰好适应窗口，宽或高占满其中一条，另一条留白。 */
export const MIN_ZOOM = 1;

/**
 * 用户缩放的上限。
 *
 * 以「适应窗口」为 1 倍，16 倍足够把常见大图放到 1:1 像素级：一张 12000px 宽的
 * 照片在 1600px 宽的 stage 里适应比例约 0.13，1:1 需要 7.7 倍，仍在范围内。
 */
export const MAX_ZOOM = 16;

/** 滚轮与快捷键每一步的倍率。 */
export const ZOOM_STEP = 1.15;

export interface Size {
  w: number;
  h: number;
}

export interface Point {
  x: number;
  y: number;
}

/** 缩放 + 平移。平移以 stage 中心为原点，单位是 stage 坐标系里的像素。 */
export interface ViewState {
  zoom: number;
  pan: Point;
}

export const IDLE_VIEW: ViewState = { zoom: MIN_ZOOM, pan: { x: 0, y: 0 } };

export function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value));
}

/** 保留两位小数：否则 1.15 连乘几轮会漂成 1.1500000000000001，右下角的百分比跟着抖。 */
function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * 90° / 270° 时可视宽高互换。
 *
 * 取模是为了让负角度和 360 的倍数也能算出正确答案，UI 传进来的值本身已经是
 * 0/90/180/270 四个值之一，这里只是不留这个前提的坑。
 */
export function swapsAxes(rotate: number): boolean {
  const normalized = ((rotate % 360) + 360) % 360;
  return normalized === 90 || normalized === 270;
}

/**
 * 适应窗口的比例：宽、高里**更紧的那一条**决定结果，另一条自然留白。
 *
 * `Math.min(avail.w / natural.w, avail.h / natural.h)` 就是「按宽或高取最大占比」：
 * 两边都能放下的最大倍率，取的是让图刚好不越界的那一个。
 *
 * 夹在 1 以内是不放大：比窗口小的照片按原始像素显示，放大到超出原生分辨率只会
 * 变糊，用户自己放大即可（MIN_ZOOM 是适应窗口，缩放上限 16 倍足够看像素）。
 *
 * 尺寸或可用空间还不可知时（首帧 stage 还没测量）返回 1，调用方负责不渲染。
 */
export function fitScale(natural: Size, available: Size): number {
  if (natural.w <= 0 || natural.h <= 0) return 1;
  if (available.w <= 0 || available.h <= 0) return 1;
  return Math.min(available.w / natural.w, available.h / natural.h, 1);
}

/**
 * 画布盒子的像素尺寸。
 *
 * 宽高来自**同一个** scale，所以宽高比等于原始宽高比，误差不超过 1px 的取整
 * （万分之一量级，肉眼不可见）。这是「图片宽高比不能变」的实现处。
 */
export function boxSize(natural: Size, scale: number, zoom: number): Size {
  const factor = scale * zoom;
  return {
    w: Math.max(1, Math.round(natural.w * factor)),
    h: Math.max(1, Math.round(natural.h * factor)),
  };
}

/** 旋转之后实际占地方的尺寸。 */
export function visualBounds(box: Size, rotated: boolean): Size {
  return rotated ? { w: box.h, h: box.w } : box;
}

/**
 * 平移上限：超出这个距离就会把图整个拖出视野。
 *
 * 两个方向各自独立：适应窗口时可视尺寸不超过 stage，上限就是 0，平移自动失效。
 */
export function panLimits(visual: Size, stage: Size): Point {
  return {
    x: Math.max(0, (visual.w - stage.w) / 2),
    y: Math.max(0, (visual.h - stage.h) / 2),
  };
}

export function clampPan(view: ViewState, limits: Point): Point {
  return {
    x: clamp(view.pan.x, -limits.x, limits.x),
    y: clamp(view.pan.y, -limits.y, limits.y),
  };
}

/**
 * 以某个屏幕点为锚缩放：那个点下面的画面内容保持不动。
 *
 * `pan' = p - (p - pan) * (z' / z)` 里的旋转让两侧同时出现、直接约掉，所以
 * 不管当前是旋转 0° 还是 90°、有没有镜像，这一个式子都对。夹取留给渲染时做
 * （{@link clampPan}），缩放过程本身不做修正，手感更连贯。
 *
 * `pointer` 是相对 stage 中心的偏移。
 */
export function zoomAtPointer(view: ViewState, factor: number, pointer: Point): ViewState {
  const zoom = clamp(round2(view.zoom * factor), MIN_ZOOM, MAX_ZOOM);
  const ratio = zoom / view.zoom;
  if (ratio === 1) return view;
  return {
    zoom,
    pan: {
      x: pointer.x - (pointer.x - view.pan.x) * ratio,
      y: pointer.y - (pointer.y - view.pan.y) * ratio,
    },
  };
}

/** 以画面中心为锚缩放，供按钮和快捷键使用。 */
export function stepZoom(view: ViewState, factor: number): ViewState {
  return zoomAtPointer(view, factor, { x: 0, y: 0 });
}

/**
 * 双击：在适应窗口与「看得清」之间来回切。
 *
 * 目标倍率取 2 倍适应尺寸和 1:1（`1 / fit`）里更近的那个：对大图来说 1:1 才是
 * 「放大是为了看清」，对小图来说 2 倍就够了，不用一步跳到原生尺寸。
 */
export function toggleDetailZoom(view: ViewState, fit: number): ViewState {
  if (view.zoom > MIN_ZOOM) return IDLE_VIEW;
  const oneToOne = fit > 0 ? 1 / fit : MAX_ZOOM;
  return {
    zoom: clamp(round2(Math.max(2, Math.min(MAX_ZOOM, oneToOne))), MIN_ZOOM, MAX_ZOOM),
    pan: { x: 0, y: 0 },
  };
}

/**
 * 「缩略图 → 原图」逐行刷新的节奏。
 *
 * # 为什么不继续用交叉淡入
 *
 * 淡入解决的是「等原图的时候别黑屏」，但它掩盖不住另一件事：缩略图只有几百像素，
 * 之前是靠 `max-w-full max-h-full` 画在盒子里的——那两条只做**上限**，不做拉伸，
 * 于是缩略图按自己的固有尺寸（480×360 之类）缩在中间，原图再一步涨到满盒。
 * 用户看到的就是「照片从小变大」，一次和清晰度无关的位移。
 *
 * 现在缩略图直接铺满整个盒子（比例不对也铺，模糊本来就看不出），原图像素再从
 * 上往下逐行盖上去。几何从头到尾没变过，变的只有清晰度。
 */

/** 逐行刷新走完一遍要多久。短到不像动画，长到能看清「正在变清晰」。 */
export const REVEAL_DURATION_MS = 260;

/**
 * 一「行」多高（设备像素）。
 *
 * 太小会把 drawImage 的调用次数推到几百次、每帧都掉帧；太大就看得见台阶。
 * 8 个设备像素在 100% 缩放下大约是 6~8 条 CSS 像素，肉眼是一条扫过去的感觉。
 */
export const REVEAL_BAND_PX = 8;

/** 整幅画下来有几行。高度不可知时也算一行，好让调用方不用特判空画布。 */
export function revealBandCount(heightPx: number, bandPx: number = REVEAL_BAND_PX): number {
  return Math.max(1, Math.ceil(Math.max(0, heightPx) / Math.max(1, bandPx)));
}

/**
 * 已经过去 `elapsedMs` 毫秒时，该画到第几行。
 *
 * 向上取整：宁可多画一行，也不要出现「最后一行迟迟不来」的停顿。返回 0 表示
 * 还没开始，返回 `total` 表示整幅画完了。
 */
export function revealedBands(
  elapsedMs: number,
  total: number,
  durationMs: number = REVEAL_DURATION_MS,
): number {
  if (total <= 0) return 0;
  if (durationMs <= 0) return total;
  const ratio = clamp(elapsedMs / durationMs, 0, 1);
  return clamp(Math.ceil(ratio * total), 0, total);
}