import type { ButtonHTMLAttributes } from "react";

interface SwitchProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onChange"> {
  /** 是否开启 */
  on: boolean;
  /** 状态切换回调 */
  onChange(next: boolean): void;
  /** 无障碍标签 */
  label: string;
  /** 选中状态下的描述(可选) */
  onLabel?: string;
  /** 未选中状态下的描述(可选) */
  offLabel?: string;
}

/**
 * Switch 开关。
 *
 * 用 button + role="switch" 而不是 checkbox,因为这是一个动作开关:
 * - 点击立即切换状态,而不是「勾上之后再确认」
 * - 选中态用琥珀填充,未选中用 surface-3 灰
 * - 拇指在轨道上滑动 12px,110ms 完成
 *
 * 一致性原则:用 Switch 的场景是「两种互斥模式之间的切换」,
 * 比如「标记模式」开/关。如果是要给一个属性赋值,仍然用 checkbox。
 */
export function Switch({
  on,
  onChange,
  label,
  onLabel,
  offLabel,
  disabled = false,
  className = "",
  ...rest
}: SwitchProps) {
  const caption = on ? onLabel : offLabel;

  return (
    <span
      className={`inline-flex shrink-0 items-center gap-2 whitespace-nowrap ${className}`}
      data-switch-state={on ? "on" : "off"}
    >
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-label={label}
        title={caption ?? label}
        data-on={on ? "true" : "false"}
        data-disabled={disabled ? "true" : "false"}
        disabled={disabled}
        onClick={() => onChange(!on)}
        className="lf-switch"
        {...rest}
      >
        <span className="lf-switch__thumb" aria-hidden="true" />
      </button>
      {/* 没有文案时不留空 span：gap-2 会凭空多出 8px，看不出是什么。 */}
      {caption ? (
        <span
          className={[
            "text-xs tracking-[0.015em] select-none transition-colors duration-(--lf-duration-fast)",
            on ? "font-medium text-accent" : "text-ink-2",
          ].join(" ")}
        >
          {caption}
        </span>
      ) : null}
    </span>
  );
}
