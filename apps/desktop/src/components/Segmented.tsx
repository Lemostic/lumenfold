import type { ReactNode } from "react";

interface Segment<T extends string> {
  value: T;
  label: string;
  icon?: ReactNode;
}

interface SegmentedProps<T extends string> {
  value: T;
  options: Array<Segment<T>>;
  onChange(value: T): void;
  label: string;
  /**
   * 写入进行中。
   *
   * 需要它是因为「点了没反应」是一种说谎：控件看上去还能点，实际上在吞掉这一次
   * 点击。与其在 `onChange` 里悄悄 return，不如让它真的变成 disabled。
   */
  disabled?: boolean;
  /**
   * 外形。
   *
   * chip = 999px 胶囊，用在设置、对话框这类独立区块里；
   * panel = 6px 直角，用在工具栏这种贴边 chrome 里。
   * 两者的圆角都取自令牌，不在组件里另开第三套。
   */
  shape?: "chip" | "panel";
}

/**
 * 分段控件。默认胶囊形（圆角规则里「芯片与头像用 999px」这一条）；
 * 工具栏用 panel 形，与整条 chrome 的 6px 控件基线对齐。
 */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
  disabled,
  shape = "chip",
}: SegmentedProps<T>) {
  const chip = shape === "chip";

  return (
    <div
      role="radiogroup"
      aria-label={label}
      aria-disabled={disabled || undefined}
      className={[
        "inline-flex shrink-0 items-center gap-0.5 border border-line bg-sunken p-0.5 lf-press",
        chip ? "rounded-full" : "rounded-md",
      ].join(" ")}
    >
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={disabled}
            onClick={() => onChange(option.value)}
            className={[
              // shrink-0 + whitespace-nowrap：工具栏挤窄时，被压缩的应该是右边的弹性留白，
              // 不是控件里的文字。文字一旦换行，「网格」会竖着排成两行。
              "inline-flex h-6 shrink-0 items-center gap-1.5 px-2.5 text-xs font-medium tracking-[0.015em] whitespace-nowrap lf-press",
              chip ? "rounded-full" : "rounded-sm",
              active ? "lf-segment-active" : "text-ink-3 hover:text-ink-2",
              disabled ? "cursor-not-allowed opacity-50 hover:text-ink-3" : "",
            ].join(" ")}
          >
            {option.icon}
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
