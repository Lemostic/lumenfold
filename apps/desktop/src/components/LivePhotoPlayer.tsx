import { useCallback, useEffect, useRef, useState } from "react";
import { Pause, Play } from "@phosphor-icons/react";

/**
 * 实况照片的播放器。
 *
 * # 为什么静态图和视频是分开的两个元素
 *
 * 实况在磁盘上是两个文件：静态图（HEIC）和那段 3 秒的 MOV。它们各有各的解码路径，
 * 而且两者都可能单独失败——iCloud 占位符没下载下来时 MOV 打不开，HEIC 照样能看。
 * 所以这里把「静态图」交给外层那套渐进刷新处理，本组件只负责**把视频叠在上面**：
 * 视频没起来时底下就是那张已经刷清楚的静态图，观感上仍然是一张正常的照片，
 * 而不是一块黑。
 *
 * # 播不出来的时候必须说清楚为什么
 *
 * 三种失败在这个界面上长得一模一样：黑屏加一个不动的播放器。分别是
 * 「云端还没下载」（后端返回的原文里带「iCloud」）、「系统缺 HEVC 解码器」
 * （Windows 上要装了「HEVC 视频扩展」）、以及文件真被删了。区别对待它们的前提是
 * 如实报出来，所以后端的错误原文直接摊在画面上。
 */
export function LivePhotoPlayer({
  src,
  fileName,
}: {
  /** `lumen://motion/...` 的地址。源的形式按平台走，见 `lib/resourceUrl.ts`。 */
  src: string;
  fileName: string;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [playing, setPlaying] = useState(true);
  const [failed, setFailed] = useState<string | null>(null);

  // 换照片就换源，并且从头开始播。key 已经带上了资产 id，但显式重置
  // currentTime 是为了回到同一张照片时不会接着上次的进度继续播。
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    setPlaying(true);
    setFailed(null);
    video.currentTime = 0;
    void video.play().catch(() => {
      // 自动播放被策略挡掉不算失败，只是没在动。
      setPlaying(false);
    });
  }, [src]);

  const toggle = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      void video.play().catch(() => undefined);
      setPlaying(true);
    } else {
      video.pause();
      setPlaying(false);
    }
  }, []);

  return (
    <>
      {/* 关键的几条属性：muted + autoplay 才能自动播（浏览器策略），loop 是实况的
          本来面目——那 3 秒就是设计成循环看的，playsInline 保证它不会把 WebView2
          拉成全屏播放器。controls 不给：原生控件和这套工具条打架。 */}
      <video
        ref={videoRef}
        data-lightbox-layer="live-motion"
        src={src}
        aria-label={`${fileName} 的实况视频`}
        className="absolute top-0 left-0 h-full w-full select-none object-contain"
        autoPlay
        muted
        loop
        playsInline
        preload="metadata"
        onError={(event) => setFailed(readMediaError(event.currentTarget.error))}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
      />

      <button
        type="button"
        onClick={toggle}
        disabled={failed !== null}
        aria-label={playing ? "暂停实况" : "播放实况"}
        title={playing ? "暂停实况" : "播放实况"}
        className="absolute bottom-4 left-4 inline-flex h-8 items-center gap-1.5 rounded-md bg-popover px-2.5 text-xs text-ink shadow-pop transition-colors hover:bg-surface-2 disabled:opacity-50"
      >
        {playing ? <Pause size={13} /> : <Play size={13} />}
        实况
      </button>

      {failed ? (
        <div className="absolute inset-x-4 bottom-14 rounded-md border border-danger-line bg-danger-soft px-3 py-2 text-xs text-danger">
          <p className="font-medium">实况视频放不出来，已经先给你看静态图</p>
          <p className="mt-0.5 break-words text-danger/90">{failed}</p>
        </div>
      ) : null}
    </>
  );
}

/**
 * 把浏览器的 MediaError 翻成一句能行动的话。
 *
 * 光说「播放失败」没有用——用户没法判断是该去 iCloud 下载，还是该去系统里装解码器。
 * `MEDIA_ERR_SRC_NOT_SUPPORTED` 这两种原因都盖住了，所以这里照实说「可能是…」
 * 而不是替用户断言某一种。
 */
function readMediaError(error: MediaError | null): string {
  if (!error) return "这段视频没有给得出可读的原因";
  switch (error.code) {
    case 3:
      return "视频解码不了。实况大多是 HEVC，Windows 上需要装「HEVC 视频扩展」才能播。";
    case 4:
      return "这个格式 WebView2 不支持解码，或者文件还没从 iCloud 下载到本机。";
    case 2:
      return "网络中断了，实况视频没能取回来。";
    default:
      return `播放失败（代码 ${error.code}${error.message ? `：${error.message}` : ""}）。`;
  }
}
