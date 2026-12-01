import { useCallback, useEffect, useRef, useState } from "react";
import {
  CaretLeft,
  CaretRight,
  CornersOut,
  CornersIn,
  Sparkle,
  X,
  ArrowCounterClockwise,
  ArrowsHorizontal,
  ArrowsVertical,
  MagnifyingGlassMinus,
  MagnifyingGlassPlus,
} from "@phosphor-icons/react";
import { IconButton } from "./Button";
import { EnhanceProgressRing } from "./EnhanceProgress";
import { motionUrlFor, originalUrlFor, useAssetMetadata, useModels } from "../state/library";
import { formatAperture, formatDateTime, formatFocalLength, formatMegapixels } from "../lib/format";
import { convertFileSrc } from "@tauri-apps/api/core";
import { bridge, describeError, hostAvailable } from "../lib/ipc";
import { enhancePercent } from "../lib/enhancementTasks";
import { EnhancePanel } from "./EnhancePanel";
import {
  IDLE_VIEW,
  MAX_ZOOM,
  MIN_ZOOM,
  ZOOM_STEP,
  boxSize,
  clampPan,
  fitScale,
  panLimits,
  stepZoom,
  swapsAxes,
  revealBandCount,
  revealedBands,
  toggleDetailZoom,
  visualBounds,
  zoomAtPointer,
} from "../lib/imageView";
import type { Size, ViewState } from "../lib/imageView";
import type { DemoAsset } from "../lib/fixtures";
import { TAG_LIVE_PHOTO, hasTag } from "../lib/types";
import type { EnhancementTask } from "../lib/types";
import { LivePhotoPlayer } from "./LivePhotoPlayer";

/**
 * 画质增强用到的模型 ID。
 *
 * 这个串是宿主注册表里的硬编码，挪到前端只是为了能在点增强之前
 * 先看一眼「这个模型到底装没装」——之前直接把错吞了，HEIC 那波用户根本不知道
 * 是「模型没下」还是「图读不出来」。
 */
const ENHANCE_MODEL_ID = "swin2sr-lightweight-x2";

/**
 * 逐行刷新那张画布的像素上限（约 32 MB）。
 *
 * 它只在「原图已解码、还没刷完」的两三百毫秒里存在，所以按适应窗口的尺寸算；
 * 真到了超预算的极端窗口（4K 屏 + 2 倍缩放）就降一档采样，而不是开一张
 * 8000×6000 的画布把内存吃穿。
 */
const REVEAL_CANVAS_MAX_PIXELS = 8_000_000;

interface LightboxProps {
  asset: DemoAsset | null;
  /** 同集合里前后资产,用于左右键切换 */
  prev: DemoAsset | null;
  next: DemoAsset | null;
  onClose(): void;
  onPrev(): void;
  onNext(): void;
}

/**
 * 最大化原图查看器。
 *
 * 问题 3:网格模式下未开启标记模式时,双击照片弹出本组件。
 *
 * 编辑相关的旋转 / 镜像(问题 5)在这里加:提供 90° 旋转和水平/垂直镜像按钮,
 * 修改只发生在本地预览,需要用户确认保存覆盖原图或保存副本。
 */
export function Lightbox({ asset, prev, next, onClose, onPrev, onNext }: LightboxProps) {
  const [transform, setTransform] = useState<Transform>({ rotate: 0, flipH: false, flipV: false });
  const [confirming, setConfirming] = useState<ConfirmMode | null>(null);
  /**
   * 是否在保存时顺便增强画质。
   *
   * 它和旋转/镜像并列，但代价完全不同：那两个是毫秒级的像素搬运，
   * 这个是几分钟的模型推理。所以它自己的状态、自己的确认文案、自己的进度条。
   */
  const [enhance, setEnhance] = useState(false);
  /**
   * 主体区域的可视尺寸。
   *
   * 1fr 网格行不会把盒子的尺寸告诉后代，而「按宽或高取最大占比」必须有一个
   * 确定的可用空间才能算，所以只能观察 stage 再交给 `fitScale`。
   */
  const [stage, setStage] = useState<Size>({ w: 0, h: 0 });
  /** stage 节点，以及挂在它身上的观察器/监听器的拆卸动作。 */
  const stageRef = useRef<HTMLDivElement | null>(null);
  const stageTeardown = useRef<(() => void) | null>(null);
  /** 画布盒子。滚轮缩放与拖动平移都只在它存在时才有意义（占位态没有它）。 */
  const canvasRef = useRef<HTMLDivElement | null>(null);
  /** 原图层本身。它在刷新期间是透明底上的「像素来源」，逐行刷新的画布从它身上取材。 */
  const originalImgRef = useRef<HTMLImageElement | null>(null);
  /** 逐行刷新用的画布。只在「原图已解码、还没刷完」的那几百毫秒里存在。 */
  const revealCanvasRef = useRef<HTMLCanvasElement | null>(null);
  /**
   * 当前盒子的像素尺寸，逐行刷新的 rAF 循环每帧都要读它。
   *
   * 写在渲染里而不是放进 state：它是被**动画**读的，一帧一次；走 state 会让
   * 「读尺寸」本身变成一次渲染，白白多出一帧延迟。
   */
  const boxRef = useRef<Size>({ w: 0, h: 0 });
  /**
   * 原图像素是否已经整幅刷完。
   *
   * 刷完就把画布撤掉、原图层直接亮起来——放大之后要的是浏览器按目标分辨率重新
   * 光栅化的实打实像素，而画布只有刷新那一刻的分辨率，继续留着反而越放大越糊。
   */
  const [revealed, setRevealed] = useState(false);
  /** 缩放倍数 + 平移偏移；适应窗口就是 {@link IDLE_VIEW}。 */
  const [view, setView] = useState<ViewState>(IDLE_VIEW);
  /** 正在拖动平移。只用来切 cursor，不参与任何计算。 */
  const [panning, setPanning] = useState(false);
  /**
   * 拖动起点。存的是「按下那一刻屏幕上的位置 + 当时的平移量」，
   * 后续每帧按位移累加，而不是逐帧累加增量——指针事件偶尔丢帧，
   * 累加增量会让拖动越拖越飘。
   */
  const dragRef = useRef<{ pointerId: number; x: number; y: number; panX: number; panY: number } | null>(
    null,
  );

  /**
   * 用 callback ref 接管 stage 节点，而不是在 mount 时抓一次。
   *
   * 没有选中照片时本组件照样挂载、只是不渲染任何东西，那种时刻 `stageRef.current`
   * 是 null，一个 `[]` 依赖的 effect 会当场早退并且**再也不会重跑**——stage 尺寸
   * 于是永远停在 0×0。旧的实现里这只会让旋转时的 `max-width` 失效（于是旋转后被
   * stage 裁掉一截），改成显式像素盒子之后它会让整块画布根本不出现。两种都是同
   * 一个根因，只是坏得更明显。节点真正挂上来的时候再接管，才是对的时机。
   */
  const attachStage = useCallback((el: HTMLDivElement | null) => {
    stageTeardown.current?.();
    stageTeardown.current = null;
    stageRef.current = el;
    if (!el) return;

    const update = () => setStage({ w: el.clientWidth, h: el.clientHeight });
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);

    // React 17+ 把 wheel 挂在 root 上，而且注册成被动监听，`onWheel` 里的
    // `preventDefault()` 不生效——不接管的话滚轮缩放会连带把外层一起滚走。
    // 所以缩放必须走这里的非被动原生监听。
    const onWheel = (event: WheelEvent) => {
      // Ctrl+滚轮留给 WebView2 的整页缩放，那是宿主自己的语义，不抢。
      if (event.ctrlKey) return;
      event.preventDefault();
      // 占位态没有画布，此时缩放没有任何画面可作用。
      if (!canvasRef.current) return;
      // 以指针为锚：那个点底下的内容保持不动，而不是永远围绕画面中心缩放。
      const rect = el.getBoundingClientRect();
      const pointer = {
        x: event.clientX - rect.left - rect.width / 2,
        y: event.clientY - rect.top - rect.height / 2,
      };
      const factor = event.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP;
      setView((current) => zoomAtPointer(current, factor, pointer));
    };
    el.addEventListener("wheel", onWheel, { passive: false });

    stageTeardown.current = () => {
      ro.disconnect();
      el.removeEventListener("wheel", onWheel);
    };
  }, []);

  // 节点被卸载时 React 会用 null 再调一次 `attachStage`，那已经清了；这里兜住的是
  // 组件整体卸载（连同节点一起消失、没有 null 回调）的那条路径。
  useEffect(() => () => stageTeardown.current?.(), []);
  /**
   * 已经解码出来的图像自身尺寸，以及它来自哪一层。
   *
   * 布局以它为准，而不是 `asset.width` / `asset.height`：索引给的是文件里存的
   * 原始宽高，而 WebView2 渲染 `<img>` 会应用 EXIF Orientation——手机竖拍照片
   * （orientation 6/8）的真实可视宽高是**对调**的。按索引尺寸算适应比例，画出来
   * 的形状就是错的，这正是「大图预览宽高比算错」的来源之一。
   *
   * 原图层始终压过缩略图层：缩略图由宿主不解 EXIF 直接缩放生成，比例可能和原图
   * 的可视比例不同，而原图才是最终要显示的那一张。
   */
  const [natural, setNatural] = useState<{ size: Size; from: "preview" | "original" } | null>(null);
  /**
   * 大图开着时轮询到的增强任务列表（全量）。
   *
   * 「这张照片有没有在跑增强」从这份列表里推导，而不是记一个自己点过的任务 id：
   * 增强可以从任务页启动，也可以是上一轮大图点了增强、关掉之后再进来——只盯
   * 自己点过的 id，重新打开时按钮会装作无事发生，看起来能再点一次，点了就是
   * 给同一张照片再排一个任务。
   */
  const [taskRows, setTaskRows] = useState<EnhancementTask[]>([]);
  /**
   * 这次大图会话里见过「运行中」的任务 id。
   *
   * 终局处理（换增强图、报失败）只认这里登记过的任务：历史记录里的成功/失败
   * 每次轮询都会出现在列表里，不加这道闸，每打开一次旧照片都会重放一遍历史。
   */
  const seenRunningRef = useRef<Set<string>>(new Set());
  const [enhancedSrc, setEnhancedSrc] = useState<string | null>(null);
  /**
   * 最近一次点增强时的失败信息。
   *
   * 之前 `.catch(() => undefined)` 把所有错误都吞了——「模型没下」「图读不出来」
   * 「ONNX Runtime 没装」统统被丢掉，用户只能对着一个看似无反应的按钮发呆。
   * 现在把错误摊在 stage 上沿，按钮、错误条、跳转入口三件套一起给。
   */
  const [enhanceError, setEnhanceError] = useState<string | null>(null);
  /**
   * 原图是否已经解码到位、可以把它的像素刷上屏了。
   *
   * 进入 Lightbox 第一帧只画缩略图层——浏览器大概率刚在网格里加载过它，
   * 直接拿到缓存里现成的画面，避免「黑屏 → 大图」那种停顿。缩略图层铺满整个
   * 盒子，所以这一帧看到的就是「同样大小、只是不清晰」的照片。
   * 原图层在背后同时加载，`decode()` 返回时由 {@link revealedBands} 从上往下
   * 逐行盖上去，全程盒子一动不动。
   */
  const [originalReady, setOriginalReady] = useState(false);
  /**
   * 缩略图层 / 原图层各自是否解码失败。
   *
   * 只有一张图的浏览器不支持的格式（HEIC、RAW 等）会两层都炸——这之前只会让用户
   * 面对一片空黑屏然后点不动关闭按钮。两侧都失败时退化成「原图暂不可用」占位,
   * 至少关得掉也知道发生了什么。
   */
  const [previewFailed, setPreviewFailed] = useState(false);
  const [originalFailed, setOriginalFailed] = useState(false);

  const metadata = useAssetMetadata(asset?.id ?? null);
  /**
   * 增强模型的本地状态。注册表里其它模型（CLIP、YuNet 等）和这个组件无关，
   * 过滤掉——注册表加载中、加载失败、模型根本不存在（演示模式）三种情形
   * 都让「模型没准备好」为真，按钮统一置灰。
   */
  const models = useModels();
  const enhanceModel = models.status === "ready"
    ? models.value.find((entry) => entry.id === ENHANCE_MODEL_ID) ?? null
    : null;
  const enhanceModelReady = enhanceModel?.status === "ready";
  const enhanceModelDownloading = enhanceModel?.status === "downloading";
  const enhanceModelBlocking = !enhanceModelReady;

  // 关闭时清掉所有临时变换:这是「查看」而不是「编辑」,不能把旋转状态留在外面。
  useEffect(() => {
    // Navigation changes the asset without closing the viewer. Reset the
    // temporary edit state so a preview never leaks into the next photo.
    setTransform({ rotate: 0, flipH: false, flipV: false });
    setConfirming(null);
    // 增强的开关同样是「这一张」的临时状态，不能带到下一张。
    setEnhance(false);
    setView(IDLE_VIEW);
    setPanning(false);
    // 拖动中切图：指针抬起事件属于上一张，不清的话下一次 pointerup 对不上
    // pointerId，光标会一直卡在 grabbing 上。
    dragRef.current = null;
    setNatural(null);
    // taskRows 不用清：运行中的任务始终按 assetId 过滤，上一张的行推不到这一张的
    // 按钮上；历史的终局行也不会再触发什么（见 seenRunningRef 的闸）。
    setEnhancedSrc(null);
    setEnhanceError(null);
    // 切到下一张时把「原图已就绪」重置回 false：缩略图层先出现，原图层重新淡入。
    // 不重置的话 prev/next 会带着上一张「已就绪」的状态闪一下大图再换。
    setOriginalReady(false);
    setPreviewFailed(false);
    setOriginalFailed(false);
    // 新的一张也要从「铺满盒子的糊图」重新刷一遍，不能接着上一张的进度条。
    setRevealed(false);
  }, [asset?.id]);

  // 增强结果出来之后 src 变了，原图层也得重新走一遍解码→淡入。
  // 不重置 originalReady 的话新 src 会以 opacity:1 直接顶替旧的 native 原图层，
  // 中间没有任何「缩略图过渡」，用户会看到画面短暂空白。
  // 尺寸同样要清：增强后的像素是原来的两倍，适应比例必须按新的尺寸重算。
  useEffect(() => {
    setOriginalReady(false);
    setRevealed(false);
    setNatural(null);
  }, [enhancedSrc]);

  /**
   * 大图开着时轮询整份增强任务列表。
   *
   * # 为什么轮询全量列表，而不是只盯自己点开的那一条
   *
   * 增强可以从「照片增强任务」页启动，也可以是上一轮大图点了增强、关掉之后再
   * 进来。只盯自己点过的 id，重新打开大图时按钮会装作无事发生——它看起来可以
   * 再点一次，点了就是给同一张照片再排一个任务。全量列表让「这张照片有没有
   * 在跑」随时可答，右上角的进度环也才有数据源。
   *
   * # 终局处理只认「见过它运行」的任务
   *
   * 历史里的成功/失败记录每次轮询都在列表里；给它们配横幅、换增强图，等于每次
   * 打开旧照片都重放一遍历史。所以结局只对 `seenRunningRef` 里登记过的 id 生效。
   */
  useEffect(() => {
    const assetId = asset?.id;
    if (!assetId || !hostAvailable) return;
    let alive = true;
    const tick = () => {
      void bridge.enhancementTasks().then((rows) => {
        if (!alive) return;
        setTaskRows(rows);
        for (const row of rows) {
          if (row.status === "running") {
            seenRunningRef.current.add(row.id);
            continue;
          }
          // delete 的返回值就是闸门：不在登记里的终局行是历史，跳过。
          if (!seenRunningRef.current.delete(row.id)) continue;
          if (row.assetId !== assetId) continue;
          if (row.status === "succeeded" && row.previewPath) {
            // 成功就地把增强结果换上去——在大图里等的正是这一刻。
            setEnhancedSrc(convertFileSrc(row.previewPath));
          } else if (row.status === "failed") {
            // 失败时把宿主给的错误摊出来；用户至少知道是「图读不出来」还是「模型炸了」。
            setEnhanceError(row.error ?? "增强失败");
          }
          // cancelled / interrupted：用户自己叫停或宿主重启过，安静地收场。
        }
      }, () => {
        // 轮询失败只影响进度刷新，任务本身还在宿主后台跑着。这里的静默是
        // 有意的：环境轮询每秒一次，一次瞬时失败就弹横幅会把查看体验打碎；
        // 读不到列表的权威报错在「照片增强任务」页，那里有重试入口。
      });
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [asset?.id, hostAvailable]);

  /**
   * 从上往下逐行把原图的像素刷到画布上。
   *
   * # 为什么是画布，而不是把原图层淡入
   *
   * 缩略图层已经铺满整个盒子了，所以这次切换**不该有任何位移**——用户抱怨的正是
   * 「照片从小变大」。原图层一旦解码完成，就以每帧几行的速度从上往下盖上去：
   * 盒子没动、比例没动，变的只有清晰度。
   *
   * # 为什么画布只活几百毫秒
   *
   * 画布的分辨率只在刷新那一刻是对的。用户放大之后要的是浏览器按目标分辨率重新
   * 光栅化的实打实像素，所以刷完就把它撤掉、原图层直接亮起来。
   *
   * # 刷新途中缩放了怎么办
   *
   * 盒子变了，画布的像素就不再对得上，继续刷等于「把一张糊图拉大」，比不刷更糟。
   * 检测到盒子尺寸变了就直接收尾，把画面交还给浏览器。
   */
  useEffect(() => {
    if (!originalReady) return;
    const canvas = revealCanvasRef.current;
    const img = originalImgRef.current;
    const target = { w: Math.round(boxRef.current.w), h: Math.round(boxRef.current.h) };
    const finish = () => setRevealed(true);
    if (!canvas || !img || target.w <= 0 || target.h <= 0 || img.naturalWidth <= 0) {
      finish();
      return;
    }

    // 画布的像素预算。适应窗口的盒子最大也就一两千宽，但 Windows 上 dpr 常见是
    // 1.25 / 1.5，算完可能还是不小——超预算就降采样，而不是开一张几百 MB 的画布。
    const dpr = window.devicePixelRatio || 1;
    const budget = Math.sqrt(REVEAL_CANVAS_MAX_PIXELS / (target.w * target.h));
    const scale = Math.max(0.25, Math.min(dpr, budget));
    const width = Math.max(1, Math.round(target.w * scale));
    const height = Math.max(1, Math.round(target.h * scale));
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      finish();
      return;
    }
    // 放大状态下相邻源像素之间要插值，否则刷出来是一格一格的马赛克。
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";

    const bands = revealBandCount(height);
    const draw = (from: number, to: number) => {
      const sourceTop = (from / bands) * img.naturalHeight;
      const sourceHeight = ((to - from) / bands) * img.naturalHeight;
      ctx.drawImage(
        img,
        0,
        sourceTop,
        img.naturalWidth,
        sourceHeight,
        0,
        (from / bands) * height,
        width,
        ((to - from) / bands) * height,
      );
    };

    // 画布一开始是空的，底下露的就是那张铺满盒子的模糊缩略图——第一帧什么都不画
    // 才是对的，之前这里先整张铺一次，逐行刷新就只剩动画效果、没有「糊 → 清」的对比。
    let drawn = 0;
    let startedAt = 0;
    let frame = 0;
    const step = (time: number) => {
      const current = boxRef.current;
      if (Math.round(current.w) !== target.w || Math.round(current.h) !== target.h) {
        finish();
        return;
      }
      if (startedAt === 0) startedAt = time;
      const next = revealedBands(time - startedAt, bands);
      if (next > drawn) {
        draw(drawn, next);
        drawn = next;
      }
      if (drawn >= bands) {
        finish();
        return;
      }
      frame = window.requestAnimationFrame(step);
    };
    frame = window.requestAnimationFrame(step);
    return () => window.cancelAnimationFrame(frame);
    // originalSrc 是在提前 return 之后才算出来的（那时 asset 已经非空），所以这里
    // 用「哪一张 + 哪一版」这两个入参当 key，含义一样，也不会踩到 TDZ。
  }, [originalReady, asset?.id, enhancedSrc]);

  useKeyboardNav(asset !== null, onPrev, onNext, onClose, setTransform, setView);

  if (asset === null) return null;

  /**
   * 显示尺寸完全由算术决定，不用 `object-fit`。
   *
   * 尺寸来源的优先级是「解码出来的真实像素 > 索引里的 width/height > 什么都不画」：
   * 原图层 decode 失败时只是丢掉了高清画面（缩略图层还在，不是黑屏），无尺寸
   * 且两层都没能取到（RAW/HEIC）时才退化成「原图暂不可用」占位。
   */
  // 这张照片正在跑的增强任务。列表来自全量轮询，所以不管任务是从哪里启动的
  // （这里、任务页、还是上一轮大图），重新打开都能被认出来。同一张照片同时
  // 只有一个运行中的任务：按钮在运行期间是 disabled 的，排不出第二个。
  const runningTask =
    taskRows.find((row) => row.assetId === asset.id && row.status === "running") ?? null;
  const runningPercent = runningTask
    ? enhancePercent(runningTask.doneTiles, runningTask.totalTiles)
    : null;
  // 缩略图不再参与定尺寸：它现在铺满盒子，用它的固有尺寸只会让盒子在原图解码那一刻
  // 再变形一次。尺寸的优先级因此是「原图解码出来的真实像素 > 索引尺寸 >
  // 缩略图尺寸（只在前两者都没有时兜底，比如读不到尺寸的 RAW）」。
  const intrinsic = (() => {
    if (natural?.from === "original") return natural.size;
    const indexed = { w: asset.width, h: asset.height };
    if (indexed.w > 0 && indexed.h > 0) return indexed;
    return natural?.size ?? indexed;
  })();
  const showPlaceholder =
    (intrinsic.w <= 0 || intrinsic.h <= 0) || (previewFailed && originalFailed);
  // 90°/270° 时可视宽高互换，所以「可用空间」也要跟着换边，否则旋转后的图会按
  // 旋转前的比例算大小，再被 stage 切掉一截。
  const rotated = swapsAxes(transform.rotate);
  const available = rotated ? { w: stage.h, h: stage.w } : stage;
  const fit = fitScale(intrinsic, available);
  /**
   * stage 还没测量出来时（首帧）画成 0×0。
   *
   * 不能先按原始像素画一帧再纠正：那正是「进来先看到一大块被裁掉的图、然后猛地
   * 缩回去」的那种闪。0×0 的盒子仍然会触发图片加载，只是暂时没有可见画面。
   */
  const measured = stage.w > 0 && stage.h > 0;
  const box = measured ? boxSize(intrinsic, fit, view.zoom) : { w: 0, h: 0 };
  // 逐行刷新的 rAF 循环每帧读它，所以必须在渲染里同步一次。effect 跑在整段渲染
  // 之后，读到的永远是这一帧算出来的盒子。
  boxRef.current = box;
  // 平移在渲染时夹取：缩放手感上不打断，图片也永远拖不出视野。
  const pan = clampPan(view, panLimits(visualBounds(box, rotated), stage));
  // 亚像素的平移量对屏幕没有意义，写进 transform 只会拖慢合成。
  const panX = Math.round(pan.x * 10) / 10;
  const panY = Math.round(pan.y * 10) / 10;
  /**
   * 旋转/镜像只作用在盒子上，缩放作用在盒子的像素尺寸上。
   *
   * 缩放走 width/height 而不是 `transform: scale()` 是有意的：写进布局尺寸，
   * 浏览器会按目标分辨率重新光栅化，放大到 1:1 时是实打实的像素；而
   * `transform: scale()` 只放大合成层里已经光栅好的那一份，越放大越糊。
   *
   * `translate` 写在最前面，它作用在父坐标系（stage）上，所以旋转之后拖动的
   * 方向仍然和屏幕一致，不会跟着画面转。没有旋转/镜像时这条串是空的，
   * 盒子不进合成层。
   */
  const canvasTransform = [`translate(${panX}px, ${panY}px)`, transformString(transform)]
    .filter(Boolean)
    .join(" ");
  // 演示图库没有 `full/` 协议，`originalUrlFor` 会回退到 thumbUrl：两层就是同一张图，
  // 解码天然瞬时，回到正常「单层」表现对它们没有意义但是不影响视觉。
  const previewSrc = asset.thumbUrl;
  const originalSrc = enhancedSrc ?? originalUrlFor(asset);
  /**
   * 实况那一段视频的地址。
   *
   * 只有标记位在位才去问地址：`motionUrlFor` 对演示资产返回 null，而「这张照片旁边
   * 有没有配对的视频」这件事宿主已经判过了，不该在前端再猜一次。
   *
   * 增强结果出来之后不播实况：增强走的是另一条推理管线，产物和那段原始 MOV 没有
   * 任何关系，把它们放在一起只会让人以为「增强后的实况」是同一段东西。
   */
  const motionSrc =
    enhancedSrc || !hasTag(asset.tags, TAG_LIVE_PHOTO) ? null : motionUrlFor(asset);

  /**
   * 记录某一层解码出来的真实像素尺寸。
   *
   * `naturalWidth/naturalHeight` 是浏览器即将光栅化的那份位图的尺寸，已经含 EXIF
   * Orientation 的影响；索引给的 `asset.width/height` 是文件里存的原始值。手机竖拍
   * 照片上两者是对调的，适应比例必须用前者算，否则画出来的形状是错的。
   *
   * 原图层压过缩略图层：缩略图由宿主不解 EXIF 直接缩放生成，原图才是最终要显示的。
   */
  const captureNatural = (layer: "preview" | "original") => (event: React.SyntheticEvent<HTMLImageElement>) => {
    const { naturalWidth, naturalHeight } = event.currentTarget;
    if (naturalWidth <= 0 || naturalHeight <= 0) return;
    const size = { w: naturalWidth, h: naturalHeight };
    setNatural((current) =>
      current?.from === "original" && layer === "preview" ? current : { size, from: layer },
    );
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`放大查看 ${asset.fileName}`}
      className="fixed inset-0 z-[var(--lf-z-dialog)] grid grid-rows-[auto_1fr_auto] bg-overlay backdrop-blur-md"
      onClick={(event) => {
        // 点击背景关闭,点击工具栏/图本身不关闭。
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <header className="drag-region flex h-11 shrink-0 items-center gap-3 border-b border-line bg-surface/85 px-3 backdrop-blur-md">
        <h2 className="min-w-0 truncate text-sm font-medium text-ink">{asset.fileName}</h2>
        <span className="tabular shrink-0 text-2xs text-ink-3">
          {asset.width} × {asset.height} · {formatMegapixels(asset.width, asset.height)} · {formatDateTime(asset.takenAt)}
        </span>
        <div className="flex-1" />
        {/* 头里所有可点控件都得包在 no-drag 里：父级 drag-region 走的是 WebView2 的
            app-region: drag,会吞掉子元素的鼠标事件让窗口拿来拖——之前裸放 IconButton,
            关窗/旋转/增强全部点不动。TitleBar 的窗口控件就是这样处理的。 */}
        <div className="no-drag flex shrink-0 items-center gap-1">
          <IconButton
            label="向左旋转 90°"
            onClick={() => setTransform((t) => ({ ...t, rotate: ((t.rotate - 90) % 360 + 360) % 360 }))}
          >
            <ArrowCounterClockwise size={15} />
          </IconButton>
          <IconButton
            label="水平镜像"
            aria-pressed={transform.flipH}
            active={transform.flipH}
            onClick={() => setTransform((t) => ({ ...t, flipH: !t.flipH }))}
          >
            <ArrowsHorizontal size={15} />
          </IconButton>
          <IconButton
            label="垂直镜像"
            aria-pressed={transform.flipV}
            active={transform.flipV}
            onClick={() => setTransform((t) => ({ ...t, flipV: !t.flipV }))}
          >
            <ArrowsVertical size={15} />
          </IconButton>
          {hasTransform(transform) ? (
            <IconButton
              label="重置变换"
              onClick={() => setTransform({ rotate: 0, flipH: false, flipV: false })}
            >
              <CornersIn size={15} />
            </IconButton>
          ) : null}

          <div aria-hidden="true" className="chrome-divider-v mx-1" />

          {/* 运行中的增强把百分比摆在按钮旁边：进度环只有个位数的像素宽度，
              精确数字读不出来，胶囊文字才是「现在到哪了」的直接回答。 */}
          {runningTask ? (
            <span
              className="tabular inline-flex h-6 shrink-0 select-none items-center rounded-md border border-accent-line bg-accent-soft px-2 text-2xs font-medium text-accent"
              title={
                runningPercent === null
                  ? "照片增强处理中（正在加载模型）"
                  : `照片增强处理中 ${runningPercent}%`
              }
            >
              {runningPercent === null ? "增强准备中" : `增强中 ${runningPercent}%`}
            </span>
          ) : null}
          <IconButton
            label={
              runningTask
                ? runningPercent === null
                  ? "照片增强处理中（正在加载模型）"
                  : `照片增强处理中 ${runningPercent}%`
                : enhancedSrc
                  ? "重新增强这张照片"
                  : enhanceModelDownloading
                    ? "等待模型下载完成后即可增强"
                    : enhanceModelReady
                      ? "立即增强照片"
                      : "需先在设置里下载增强模型"
            }
            aria-pressed={runningTask !== null}
            active={runningTask !== null}
            disabled={runningTask !== null || !hostAvailable || (enhanceModelBlocking && !enhanceModelDownloading)}
            onClick={() => {
              if (!hostAvailable) return;
              if (enhanceModelBlocking) {
                // 模型没下：点按钮不去 IPC,把话术摆出来,引导用户去设置页。
                setEnhanceError("画质增强模型还没下载,请打开「设置 → 模型」下载 Swin2SR Lightweight x2 后再试");
                return;
              }
              setEnhanceError(null);
              void bridge.startEnhancement(asset.id)
                .then((row) => {
                  // 立刻登记并塞进列表，不等下一次轮询（最多 1 秒）才亮出进度环。
                  seenRunningRef.current.add(row.id);
                  setTaskRows((rows) => [...rows.filter((existing) => existing.id !== row.id), row]);
                })
                .catch((error: unknown) => setEnhanceError(describeError(error)));
            }}
          >
            {runningTask ? (
              <EnhanceProgressRing
                progress={{ done: runningTask.doneTiles, total: runningTask.totalTiles }}
              />
            ) : (
              <Sparkle size={15} />
            )}
          </IconButton>

          <div aria-hidden="true" className="chrome-divider-v mx-1" />

          <IconButton label="关闭" onClick={onClose}>
            <X size={15} />
          </IconButton>
        </div>
      </header>

      {enhanceError ? (
        <div className="flex shrink-0 items-center gap-2 border-b border-danger-line bg-danger-soft px-3 py-1.5 text-xs text-danger">
          <span className="flex-1 truncate" title={enhanceError}>{enhanceError}</span>
          {enhanceModelBlocking ? (
            <button
              type="button"
              onClick={async () => {
                onClose();
                const { ui } = await import("../state/ui");
                ui.setView("settings");
              }}
              className="lf-press inline-flex h-6 shrink-0 items-center rounded-md border border-danger-line bg-surface-2 px-2 text-2xs font-medium text-ink-2 hover:bg-surface-3 hover:text-ink"
            >
              打开设置
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => setEnhanceError(null)}
            aria-label="关闭提示"
            className="lf-press inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-danger/80 hover:bg-danger-line/30 hover:text-danger"
          >
            <X size={12} />
          </button>
        </div>
      ) : null}

      <div
        ref={attachStage}
        style={{ touchAction: "none" }}
        className="relative grid min-h-0 place-items-center overflow-hidden bg-sunken"
      >
        {showPlaceholder ? (
          <div className="flex flex-col items-center gap-3 text-center text-sm text-ink-3">
            <p>这张照片暂不可用预览</p>
            <p className="text-2xs text-ink-3/80">
              {asset.fileName.split(".").pop()?.toUpperCase() ?? ""} 格式浏览器无法解码，或网络未能取到原图
            </p>
            <button
              type="button"
              onClick={onClose}
              className="inline-flex h-7 items-center rounded-md bg-popover px-3 text-xs text-ink-2 transition-colors hover:bg-surface-2 hover:text-ink"
            >
              关闭预览
            </button>
          </div>
        ) : (
          /* 画布盒子：宽高是算出来的适应尺寸 × 用户缩放，宽高比由算术保证。
             两层图都绝对定位填进它，谁也不需要 object-fit。 */
          <div
            ref={canvasRef}
            data-lightbox-canvas={view.zoom === MIN_ZOOM ? "fit" : "zoomed"}
            className="relative select-none"
            style={{
              width: `${box.w}px`,
              height: `${box.h}px`,
              transform: canvasTransform,
              cursor: view.zoom > MIN_ZOOM ? (panning ? "grabbing" : "grab") : "default",
            }}
            onDoubleClick={() => setView((current) => toggleDetailZoom(current, fit))}
            onPointerDown={(event) => {
              // 只有放大之后才需要拖动；适应窗口时平移上限是 0，拖了也不会动。
              if (event.button !== 0 || view.zoom <= MIN_ZOOM) return;
              dragRef.current = {
                pointerId: event.pointerId,
                x: event.clientX,
                y: event.clientY,
                panX: pan.x,
                panY: pan.y,
              };
              event.currentTarget.setPointerCapture(event.pointerId);
              setPanning(true);
            }}
            onPointerMove={(event) => {
              const drag = dragRef.current;
              if (!drag || drag.pointerId !== event.pointerId) return;
              setView((current) => ({
                ...current,
                pan: {
                  x: drag.panX + (event.clientX - drag.x),
                  y: drag.panY + (event.clientY - drag.y),
                },
              }));
            }}
            onPointerUp={(event) => {
              if (dragRef.current?.pointerId !== event.pointerId) return;
              dragRef.current = null;
              setPanning(false);
            }}
            onPointerCancel={(event) => {
              if (dragRef.current?.pointerId !== event.pointerId) return;
              dragRef.current = null;
              setPanning(false);
            }}
          >
            {/* 缩略图层：一直铺满整个盒子，铺到原图像素刷完为止。
                直接用 asset.thumbUrl 是因为网格里已经加载过它，进入全屏就是
                「缓存里的图直接铺开」——不会黑屏。

                这里是「100% 比例但不清楚」的那一层，所以给的是 w/h 全满而不是
                `max-w-full max-h-full`：那两条只是**上限**，缩略图只有 480 像素宽，
                会被按自己的固有尺寸缩在盒子中间，原图再一步涨到满盒——用户看到的就是
                「照片从小变大」。现在比例从第一帧到最后一帧都是满盒，变的只有清晰度。

                铺满也顺带解决了比例不一致：宿主不解 EXIF 生成缩略图，手机竖拍照片的
                缩略图和原图可视比例是对调的，拉伸会让它短暂地「拧」一下——但那张图
                本来就是糊的，几百毫秒内就被原图像素逐行盖掉了。 */}
            <img
              key={`preview-${asset.id}`}
              data-lightbox-layer="preview"
              src={previewSrc}
              alt=""
              draggable={false}
              aria-hidden={revealed}
              onError={() => setPreviewFailed(true)}
              onLoad={captureNatural("preview")}
              className="absolute top-0 left-0 block h-full w-full select-none"
            />
            {/* 原图层：在缩略图背后同时加载。它平时是透明的，扮演两个角色——解码完成的
                触发器，以及逐行刷新时画布的像素来源。刷完之后才直接亮起来。

                `decode()` 比 onLoad 严格：onLoad 只代表字节到位，大图刚下载完还没渲染完时
                切过来会再次看到一次 partial frame。`decoding="async"` 避免大图解码卡住主线程。 */}
            <img
              ref={originalImgRef}
              key={`original-${asset.id}-${enhancedSrc ?? "native"}`}
              data-lightbox-layer="original"
              data-lightbox-original-ready={revealed ? "true" : "false"}
              src={originalSrc}
              alt={asset.fileName}
              draggable={false}
              decoding="async"
              onError={() => setOriginalFailed(true)}
              onLoad={(event) => {
                captureNatural("original")(event);
                // onLoad 只代表字节到位；用 decode() 等到真正解码完成再刷,
                // 否则大图刚解到一半就显示会再次看到一次 partial frame。
                // `decoding="async"` 避免大图解码把主线程卡住。
                const img = event.currentTarget;
                let settled = false;
                // 安全网:decode() 在某些浏览器对超大图/损坏图可能长时间不返回,
                // 8 秒后按已解码处理,让用户至少看到画面而不是无尽等待。
                const timeout = window.setTimeout(() => {
                  if (settled) return;
                  settled = true;
                  setOriginalReady(true);
                }, 8000);
                img.decode().then(
                  () => {
                    if (settled) return;
                    settled = true;
                    window.clearTimeout(timeout);
                    setOriginalReady(true);
                  },
                  () => {
                    // 解码失败时不刷——继续让铺满盒子的缩略图层撑住,等用户关掉。
                    if (settled) return;
                    settled = true;
                    window.clearTimeout(timeout);
                  },
                );
              }}
              className="absolute top-0 left-0 block h-full w-full select-none"
              style={{ opacity: revealed ? 1 : 0 }}
            />
            {/* 逐行刷新用的画布：只在这两三百毫秒里存在，从上往下把原图的像素一条条
                盖到铺满盒子的缩略图上。刷完就撤掉（revealed），原图层直接亮起来——
                画布只有刷新那一刻的分辨率，继续留着会让放大之后的画面越放大越糊。 */}
            {originalReady && !revealed ? (
              <canvas
                ref={revealCanvasRef}
                data-lightbox-layer="reveal"
                aria-hidden
                className="pointer-events-none absolute top-0 left-0 block h-full w-full"
              />
            ) : null}
            {/* 实况图层：只在静态图已经刷清楚之后才叠上来。
                先让照片变清楚、再让它动起来——反过来做的话用户看到的是一张糊的图
                在动，而「糊」和「动」这两件事混在一起最容易被当成加载卡住。
                motionSrc 为 null 是演示图库，那边没有配对的视频可播。
                `|| originalFailed`：静态图解不开时不该把实况也一起扣住——那段 MOV
                往往还是好的，而这正是用户唯一还能看到的东西。 */}
            {(revealed || originalFailed) && motionSrc ? (
              <LivePhotoPlayer key={`motion-${asset.id}`} src={motionSrc} fileName={asset.fileName} />
            ) : null}
          </div>
        )}

        {showPlaceholder ? null : (
          /* 缩放控件：滚轮是主路径，但滚轮没有可发现性，键盘也不是人人知道，
             所以给一组常驻按钮。百分比以「适应窗口」为 100%。 */
          <div
            className="absolute right-4 bottom-4 flex items-center gap-0.5 rounded-md border border-line-strong bg-popover/92 p-0.5 shadow-pop backdrop-blur-sm"
            onPointerDown={(event) => event.stopPropagation()}
          >
            <IconButton
              label="缩小"
              size="sm"
              disabled={view.zoom <= MIN_ZOOM}
              onClick={() => setView((current) => stepZoom(current, 1 / ZOOM_STEP))}
            >
              <MagnifyingGlassMinus size={13} />
            </IconButton>
            <button
              type="button"
              onClick={() => setView(IDLE_VIEW)}
              disabled={view.zoom === MIN_ZOOM}
              aria-label="恢复适应窗口大小"
              className="lf-press min-w-11 rounded px-1 text-2xs tabular-nums text-ink hover:text-accent disabled:cursor-not-allowed disabled:text-ink-3"
            >
              {Math.round(view.zoom * 100)}%
            </button>
            <IconButton
              label="放大"
              size="sm"
              disabled={view.zoom >= MAX_ZOOM}
              onClick={() => setView((current) => stepZoom(current, ZOOM_STEP))}
            >
              <MagnifyingGlassPlus size={13} />
            </IconButton>
          </div>
        )}
        {prev ? (
          <button
            type="button"
            aria-label="上一张"
            title="上一张 (←)"
            onClick={onPrev}
            className="lf-press absolute top-1/2 left-3 -translate-y-1/2 flex h-9 w-9 items-center justify-center rounded-full border border-line-strong bg-popover/90 text-ink shadow-pop backdrop-blur-sm hover:border-accent-line hover:text-accent"
          >
            <CaretLeft size={16} weight="bold" />
          </button>
        ) : null}
        {next ? (
          <button
            type="button"
            aria-label="下一张"
            title="下一张 (→)"
            onClick={onNext}
            className="lf-press absolute top-1/2 right-3 -translate-y-1/2 flex h-9 w-9 items-center justify-center rounded-full border border-line-strong bg-popover/90 text-ink shadow-pop backdrop-blur-sm hover:border-accent-line hover:text-accent"
          >
            <CaretRight size={16} weight="bold" />
          </button>
        ) : null}
      </div>

      <footer className="lf-panel-top flex h-(--lf-chrome-toolbar) shrink-0 items-center justify-between gap-3 border-t border-line bg-surface/90 px-3 backdrop-blur-md">
        <div className="min-w-0 flex-1 truncate text-2xs text-ink-3">
          {metadata.status === "ready" && metadata.value ? (
            <span className="tabular text-ink-2">
              {[
                [metadata.value.cameraMake, metadata.value.cameraModel].filter(Boolean).join(" ") || "未知机身",
                metadata.value.lens,
                metadata.value.focalLengthMm !== null ? formatFocalLength(metadata.value.focalLengthMm) : null,
                metadata.value.aperture !== null ? formatAperture(metadata.value.aperture) : null,
                metadata.value.shutter,
                metadata.value.iso !== null ? `ISO ${metadata.value.iso}` : null,
              ]
                .filter(Boolean)
                .join("  ·  ")}
            </span>
          ) : (
            <span>拍摄参数载入中…</span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            disabled={!hasTransform(transform) && !enhance}
            onClick={() => setConfirming("copy")}
            className="lf-press inline-flex h-7 items-center gap-1.5 rounded-md border border-line bg-surface-2 px-2.5 text-xs font-medium text-ink-2 hover:border-line-strong hover:bg-surface-3 hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
          >
            保存副本
          </button>
          <button
            type="button"
            disabled={!hasTransform(transform) && !enhance}
            onClick={() => setConfirming("overwrite")}
            className="lf-press inline-flex h-7 items-center gap-1.5 rounded-md bg-accent px-2.5 text-xs font-medium text-accent-ink hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-40"
          >
            <CornersOut size={13} />
            保存覆盖
          </button>
        </div>
      </footer>

      {confirming !== null ? (
        <SaveDialog
          mode={confirming}
          asset={asset}
          transform={transform}
          enhance={enhance}
          onCancel={() => setConfirming(null)}
          onSaved={() => {
            setConfirming(null);
            setTransform({ rotate: 0, flipH: false, flipV: false });
            setEnhance(false);
          }}
        />
      ) : null}
    </div>
  );
}

interface Transform {
  rotate: number;
  flipH: boolean;
  flipV: boolean;
}

function hasTransform(t: Transform): boolean {
  return t.rotate !== 0 || t.flipH || t.flipV;
}

/**
 * 旋转/镜像合成一条 transform 字符串。
 *
 * 没有变换时返回空串而不是 `scale(1)`：这里写下的任何 `transform` 都会让盒子
 * 进入独立合成层，能少一层就少一层，拖动和大图滚动才不掉帧。
 * 用户缩放不在这条串里——它作用在盒子的像素尺寸上，见 `boxSize`。
 */
function transformString(t: Transform): string {
  const transforms: string[] = [];
  if (t.rotate !== 0) transforms.push(`rotate(${t.rotate}deg)`);
  if (t.flipH || t.flipV) {
    transforms.push(`scale(${t.flipH ? -1 : 1}, ${t.flipV ? -1 : 1})`);
  }
  return transforms.join(" ");
}

type ConfirmMode = "overwrite" | "copy";

interface SaveDialogProps {
  mode: ConfirmMode;
  asset: DemoAsset;
  transform: Transform;
  /** 保存时是否顺便跑一次画质增强 */
  enhance: boolean;
  onCancel(): void;
  onSaved(): void;
}

/**
 * 保存确认对话框(问题 5)。
 *
 * 旋转/镜像的「应用」是不可逆操作:
 * - 覆盖原图:用户接受丢失原方向/翻转
 * - 保存副本:原图保留,新文件以 _rotated / _mirrored 后缀落到同目录
 *
 * 必须二次确认,不能让旋转按钮就那么直接写入磁盘。
 *
 * 画质增强叠在同一套确认里,但它多了一件事:代价。旋转是毫秒级的,增强是分钟级的,
 * 所以开着增强时这里会额外说明预计耗时、显示进度、并提供取消。
 */
function SaveDialog({ mode, asset, transform, enhance, onCancel, onSaved }: SaveDialogProps) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const description =
    mode === "overwrite"
      ? enhance
        ? "原图将被新方向/镜像覆盖,并且就地做一次画质增强。这个动作不可撤销——如果你想保留原图,请选保存副本。"
        : "原图将被新方向/镜像覆盖。这个动作不可撤销——如果你想保留原图,请选保存副本。"
      : enhance
        ? "原图保留,新文件按方向与镜像后的结果写到同目录,文件名带上 _rotated / _mirrored / _enhanced 后缀。增强的全部耗时都花在这个副本上,原图一个字节都不会动。"
        : "原图保留,新文件按方向与镜像后的结果写到同目录,文件名带上 _rotated / _mirrored 后缀。";

  return (
    <div
      className="fixed inset-0 z-[var(--lf-z-toast)] grid place-items-center bg-overlay p-6 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="确认保存"
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onCancel();
      }}
    >
      <div className="chrome-modal w-full max-w-[460px] rounded-lg p-4">
        <h3 className="text-md font-medium tracking-tight text-ink">
          {mode === "overwrite" ? "保存覆盖到原图" : "保存为副本"}
        </h3>
        <p className="mt-2 text-sm leading-relaxed text-ink-2 text-pretty">{description}</p>

        <ul className="mt-3 flex flex-col gap-1.5 rounded-md border border-line bg-sunken p-3 text-xs text-ink-2">
          <li className="flex items-baseline justify-between gap-3">
            <span className="text-ink-3">文件</span>
            <span className="selectable truncate">{asset.fileName}</span>
          </li>
          <li className="flex items-baseline justify-between gap-3">
            <span className="text-ink-3">变换</span>
            <span className="tabular text-ink-2">{describeTransform(transform)}</span>
          </li>
          {enhance ? (
            <li className="flex items-baseline justify-between gap-3">
              <span className="text-ink-3">增强</span>
              <span className="text-ink-2">开</span>
            </li>
          ) : null}
        </ul>

        {enhance ? (
          <EnhancePanel width={asset.width} height={asset.height} busy={busy} />
        ) : null}

        {failure ? (
          <p className="mt-3 rounded-md border border-danger-line bg-danger-soft p-2 text-xs text-danger">
            {failure}
          </p>
        ) : null}

        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="inline-flex h-8 items-center rounded-md px-3 text-sm text-ink-2 transition-colors hover:bg-surface-2 hover:text-ink disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            onClick={async () => {
              setBusy(true);
              setFailure(null);
              try {
                await saveTransform(asset, transform, mode, enhance);
                onSaved();
              } catch (error: unknown) {
                setFailure(String(error));
              } finally {
                setBusy(false);
              }
            }}
            disabled={busy}
            className={[
              "inline-flex h-8 items-center rounded-md px-3 text-sm font-medium transition-colors disabled:opacity-50",
              mode === "overwrite"
                ? "bg-accent text-accent-ink hover:bg-accent-hover"
                : "bg-surface-2 text-ink hover:bg-surface-3",
            ].join(" ")}
          >
            {busy ? "正在保存…" : mode === "overwrite" ? "确认覆盖" : "确认保存副本"}
          </button>
        </div>
      </div>
    </div>
  );
}

function describeTransform(t: Transform): string {
  const parts: string[] = [];
  if (t.rotate !== 0) parts.push(`旋转 ${t.rotate}°`);
  if (t.flipH) parts.push("水平镜像");
  if (t.flipV) parts.push("垂直镜像");
  return parts.length === 0 ? "无变换" : parts.join(" · ");
}

/**
 * 调用宿主命令保存变换。
 *
 * 真实宿主在 src-tauri 里实现具体逻辑,这里走 ui.store 注入的 handler,
 * 演示模式抛错,被 SaveDialog 捕获并显示。
 *
 * 设计上让 host/IPC 决定如何落盘:旋转和镜像会改 EXIF Orientation 还是
 * 像素本身,这是产品的策略问题,不放在前端。
 */
async function saveTransform(
  asset: DemoAsset,
  transform: Transform,
  mode: ConfirmMode,
  enhance: boolean,
): Promise<void> {
  // 演示模式:通过 window 全局注入的 host handler 找不到时,主动抛错。
  const handler = (window as unknown as { __lumenfoldEdit?: EditHandler }).__lumenfoldEdit;
  if (typeof handler !== "function") {
    throw new Error("当前运行模式没有图片编辑能力,无法保存");
  }
  await handler({ assetId: asset.id, transform, mode, enhance });
}

interface EditRequest {
  assetId: string;
  transform: Transform;
  mode: ConfirmMode;
  /** 在几何变换之后再做一次画质增强；老调用方不传就是 false */
  enhance?: boolean;
}

type EditHandler = (req: EditRequest) => Promise<void>;

/**
 * 注入 host 编辑能力。在 useOpenLibrary 或 main.tsx 里调用一次。
 * 真实模式下由 Tauri 的 Rust 命令桥接,演示模式下抛错。
 */
export function bindEditHandler(handler: EditHandler | null): void {
  (window as unknown as { __lumenfoldEdit?: EditHandler }).__lumenfoldEdit =
    handler ?? undefined;
}

/**
 * 弹窗内的键盘导航。
 *
 * 所有回调都走 ref 转发，effect 只依赖 `active`：早先依赖数组里带着 `transform`，
 * 每转一次就摘挂一次 window 监听，没必要。缩放键走的是同一套——`+`/`-` 以画面
 * 中心为锚，`0` 回到适应窗口。
 */
function useKeyboardNav(
  active: boolean,
  onPrev: () => void,
  onNext: () => void,
  onClose: () => void,
  setTransform: React.Dispatch<React.SetStateAction<Transform>>,
  setView: React.Dispatch<React.SetStateAction<ViewState>>,
) {
  const prev = useRef(onPrev);
  const next = useRef(onNext);
  const close = useRef(onClose);
  const setT = useRef(setTransform);
  const setV = useRef(setView);
  prev.current = onPrev;
  next.current = onNext;
  close.current = onClose;
  setT.current = setTransform;
  setV.current = setView;

  useEffect(() => {
    if (!active) return;
    const handler = (event: KeyboardEvent) => {
      // 目标在输入框里时,把 Lightbox 的快捷键让出来。
      const target = event.target;
      if (target instanceof HTMLElement) {
        const tag = target.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        prev.current();
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        next.current();
      } else if (event.key === "Escape") {
        event.preventDefault();
        close.current();
      } else if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        setV.current((view) => stepZoom(view, ZOOM_STEP));
      } else if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        setV.current((view) => stepZoom(view, 1 / ZOOM_STEP));
      } else if (event.key === "0") {
        event.preventDefault();
        setV.current(IDLE_VIEW);
      } else if (event.key.toLowerCase() === "r") {
        event.preventDefault();
        setT.current((t) => ({ ...t, rotate: ((t.rotate + 90) % 360 + 360) % 360 }));
      } else if (event.key.toLowerCase() === "m") {
        event.preventDefault();
        setT.current((t) => ({ ...t, flipH: !t.flipH }));
      } else if (event.key.toLowerCase() === "v") {
        event.preventDefault();
        setT.current((t) => ({ ...t, flipV: !t.flipV }));
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [active]);
}
