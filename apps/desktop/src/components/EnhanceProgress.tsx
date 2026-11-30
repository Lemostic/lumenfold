import { enhancePercent } from "../lib/enhancementTasks";

/**
 * 画质增强的进度显示件：一条横条（EnhanceProgressBar）和一个圆环（EnhanceProgressRing）。
 *
 * # 为什么抽出来
 *
 * 增强进度的展示一共有三处：保存对话框里的 EnhancePanel、照片增强任务页的每一行、
 * 大图预览右上角的增强按钮。三处读的都是同一种「done/total 瓦片」数据，也都面对
 * 同一个问题——total 为 0 是**进度未知**（模型还在建），不是 0%。
 * 把「未知怎么画」写死在一个地方，就不会有哪个页面把它画成一个像卡死的不动条。
 */

export interface EnhanceProgressLike {
  done: number;
  total: number;
}

/**
 * 线性进度条。`total` 为 0 时给一条不确定的满格脉冲底色，而不是静止的 0%。
 */
export function EnhanceProgressBar({
  progress,
  label = "画质增强进度",
  className = "",
}: {
  progress: EnhanceProgressLike | null;
  /** 读屏标签。同一个页面上可能有多条进度（多任务并行），说出来是谁的。 */
  label?: string;
  /** 布局间距等外联样式；进度条本体不留边距，交给调用方排版。 */
  className?: string;
}) {
  const total = progress?.total ?? 0;
  const done = progress?.done ?? 0;
  const percent = enhancePercent(done, total);

  return (
    <div
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent ?? undefined}
      aria-label={label}
      className={`h-1.5 w-full overflow-hidden rounded-full bg-surface-3 ${className}`}
    >
      <div
        className={[
          "h-full rounded-full bg-accent transition-[width] duration-(--lf-duration)",
          percent === null ? "w-full animate-pulse" : "",
        ].join(" ")}
        style={percent === null ? undefined : { width: `${percent}%` }}
      />
    </div>
  );
}

/**
 * 圆环进度，给按钮里的图标位用（大图预览右上角的增强按钮）。
 *
 * `total` 为 0 时整环慢速旋转——和「加载中」的手势一致，但它是**环**，
 * 与旁边静态的旋转/镜像图标一眼就能区分开。
 */
export function EnhanceProgressRing({
  progress,
  size = 16,
}: {
  progress: EnhanceProgressLike;
  /** 直径（px）。要和它替换掉的图标尺寸一致。 */
  size?: number;
}) {
  const percent = enhancePercent(progress.done, progress.total);
  const stroke = 2.5;
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;

  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      aria-hidden
      className={percent === null ? "animate-spin" : undefined}
    >
      {/* 底环：完整一圈的轨道线，让「还差多少」有参照物。 */}
      <circle
        cx={size / 2}
        cy={size / 2}
        r={radius}
        fill="none"
        strokeWidth={stroke}
        className="stroke-line"
      />
      {/* 进度弧：从 12 点方向顺时针走。indeterminate 时画一段弧随整体旋转。 */}
      <circle
        cx={size / 2}
        cy={size / 2}
        r={radius}
        fill="none"
        strokeWidth={stroke}
        strokeLinecap="round"
        className="stroke-accent"
        strokeDasharray={
          percent === null ? `${circumference * 0.25} ${circumference * 0.75}` : `${(circumference * percent) / 100} ${circumference}`
        }
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
      />
    </svg>
  );
}
