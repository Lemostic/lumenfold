import type { CSSProperties } from "react";

/** 归一化的人脸框 `[x, y, w, h]`，相对整张照片。 */
export type FaceBox = readonly [number, number, number, number];

/**
 * 人脸定位头像的几何。
 *
 * 抽成纯函数是因为这里的数学**必须**能被单独验证：尺寸按像素算、
 * 定位按容器的百分比算，写混一个就是"头像裁到了天上"这种一眼看得见
 * 但很难查的错。
 *
 * # 为什么不用 object-position
 *
 * `object-position` 的百分比是「图片的 P% 对齐容器的 P%」，它只在图片
 * 比容器更宽/更高时才有可移动的溢出量。照片本身接近正方形时图片和容器
 * 等宽，那一维**完全没有效果**，人脸不会居中——而正方形照片在手机相册里
 * 是常态。
 *
 * # 定位表达式里的三个数各是什么
 *
 * * `50%` —— 容器的真实中心，由浏览器解析，所以不必知道容器到底多大；
 * * `<imgW>px` —— 图片的显示宽度，由脸的长边和 `aspect` 定出来；
 * * `max/min` —— 覆盖约束：脸贴近照片边缘时，纯粹居中会让图片的另一侧
 *   离开容器，露出底色。夹住之后图片始终盖满容器，代价是人脸略微偏离
 *   中心——那远比一片空白好。
 */
export function faceCropGeometry(
  box: FaceBox,
  size: number,
  fill: number,
  /** 图片的宽高比（`width / height`）。用于算出另一维的尺寸。 */
  aspect: number,
): { imageStyle: CSSProperties; style: CSSProperties } {
  const [x, y, w, h] = box;
  // 取脸的长边作为「脸的尺寸」，并夹住下界：一个误检出的极小框
  // 会把图放大到失真。
  const span = Math.max(w, h, 0.02);
  // 上界 4 倍：再大只是在放大像素，脸反而更糊。
  const scale = Math.min(4, Math.max(1, fill / span));
  const extent = scale * size;

  // 脸竖向（h ≥ w）时由高度定尺寸，横向时由宽度定；另一维按图片自己的
  // 宽高比算出来，于是 clamp 的两个方向都有确切数字可用。
  const ratio = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
  const isTall = h >= w;
  const imgW = isTall ? extent * ratio : extent;
  const imgH = isTall ? extent : extent / ratio;

  const cx = x + w / 2;
  const cy = y + h / 2;

  // `min(0, max(容器宽 - 图片宽, 居中位置))`：既让脸尽量居中，
  // 又不让图片的任何一侧离开容器。表达式整体交给浏览器求值。
  const left = `min(0px, max(calc(100% - ${imgW.toFixed(2)}px), calc(50% - ${(cx * imgW).toFixed(2)}px)))`;
  const top = `min(0px, max(calc(100% - ${imgH.toFixed(2)}px), calc(50% - ${(cy * imgH).toFixed(2)}px)))`;

  return {
    imageStyle: {
      width: `${imgW.toFixed(2)}px`,
      height: `${imgH.toFixed(2)}px`,
    },
    style: {
      position: "absolute",
      left,
      top,
      // 脸可能被放大到超过容器，绝不能让它被 preflight 的 max-width 夹住。
      maxWidth: "none",
    },
  };
}

/**
 * 人脸定位头像。
 *
 * 人物的封面是 `coverAssetId`——一整张照片。直接把这张照片当头像显示，
 * 用户看到的多半是一张缩到看不清脸的合影或者风景。后端因此把**那张脸的
 * 归一化框**一起给了回来（`coverBox`），这里用它在浏览器里裁出人脸，
 * 全程只用到那张已经缓存的缩略图，不需要为每张脸另存一份裁片——
 * 一万个人就是一万张小图，而这里一个字节都不用多存。
 *
 * 容器由调用方决定形状（方形头像 / 卡片封面），内部始终 `h-full w-full`
 * 撑满并负责裁切。`size` 是**容器短边的像素值**（脸显示多大由它决定），
 * `aspect` 是被裁照片的宽高比。`box` 为 `null`（演示数据、老索引）时
 * 退化成普通的 cover 显示。
 */
export function FaceCrop({
  src,
  box,
  size,
  aspect,
  alt = "",
  fill = 0.62,
  className = "",
}: {
  src: string;
  box: FaceBox | null | undefined;
  /** 容器短边的像素值。 */
  size: number;
  /** 照片的宽高比（`width / height`）。 */
  aspect: number;
  alt?: string;
  className?: string;
  /** 脸占容器短边的比例。0.62 大致是证件照里头占画面的比例。 */
  fill?: number;
}) {
  if (!box) {
    return (
      <img
        src={src}
        alt={alt}
        loading="lazy"
        decoding="async"
        className={`block h-full w-full object-cover ${className}`}
      />
    );
  }

  const geometry = faceCropGeometry(box, size, fill, aspect);
  return (
    <span className={`relative block h-full w-full overflow-hidden ${className}`}>
      <img
        src={src}
        alt={alt}
        loading="lazy"
        decoding="async"
        className="block"
        style={{ ...geometry.imageStyle, ...geometry.style }}
      />
    </span>
  );
}
