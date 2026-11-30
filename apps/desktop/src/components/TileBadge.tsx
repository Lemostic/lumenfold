import { TAG_ANIMATED, TAG_LIVE_PHOTO, hasTag } from "../lib/types";
import type { DemoAsset } from "../lib/fixtures";

/**
 * 格子右上角的类别角标。
 *
 * # 为什么实况和动图要分开两个词
 *
 * 它们的用户预期完全不同：「动图」是双击就会自己动的 GIF，点开和不点开一个样；
 * 「实况」是一张照片加一段三秒的视频，不点开就永远只是一张静止的 HEIC。把两者
 * 混在一个「动图」角标里，用户看到角标却不知道点进去会发生什么。
 *
 * 缩略图是静止的第一帧，所以这两个提示都不能省——不然用户会以为图库把它们拍平了。
 *
 * 两个标记位理论上可以同时成立（一张 GIF 旁边放着同名 mp4），所以这里是并排而不是
 * 二选一：同一个位置叠两个角标只会互相盖住。
 */
export function TileBadge({
  asset,
  offset = "sm",
}: {
  asset: Pick<DemoAsset, "tags">;
  /** `sm` 给网格里的格子，`md` 给照片墙上那张大得多的主图。 */
  offset?: "sm" | "md";
}) {
  const badges: string[] = [];
  if (hasTag(asset.tags, TAG_LIVE_PHOTO)) badges.push("实况");
  if (hasTag(asset.tags, TAG_ANIMATED)) badges.push("动图");
  if (badges.length === 0) return null;

  const position =
    offset === "sm" ? "top-1.5 right-1.5 px-1 py-px text-2xs leading-tight" : "top-3 right-3 px-1.5 py-0.5 text-2xs";

  return (
    <span aria-hidden="true" className={`lf-tile-badge absolute flex gap-0.5 ${position}`}>
      {badges.map((label) => (
        <span key={label} className="rounded-xs bg-black/65 font-medium text-white">
          {label}
        </span>
      ))}
    </span>
  );
}
