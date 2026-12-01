import { useState, type ReactNode } from "react";
import { ArrowRight, Check, Copy, SidebarSimple } from "@phosphor-icons/react";
import { Rating } from "../components/Rating";
import { IconButton } from "../components/Button";
import { FaceCrop } from "../components/FaceCrop";
import { TileBadge } from "../components/TileBadge";
import { useAssetFaces, useAssetMetadata } from "../state/library";
import { ui, useUi } from "../state/ui";
import {
  formatAperture,
  formatBytes,
  formatDateTime,
  formatGps,
  formatMegapixels,
} from "../lib/format";
import type { DemoAsset } from "../lib/fixtures";

interface InspectorProps {
  asset: DemoAsset | null;
  selectedCount: number;
}

/**
 * 检查器。窄窗(<1180px)下脱离布局列、浮在内容之上;宽窗下是常驻的第三列,
 * 元数据不占用内容区。
 */
export function Inspector({ asset, selectedCount }: InspectorProps) {
  const inspectorOpen = useUi((s) => s.inspectorOpen);

  if (!inspectorOpen) return null;

  return (
    <aside
      aria-label="检查器"
      className={[
        "lf-panel-top flex w-(--lf-chrome-inspector) shrink-0 flex-col border-l border-line bg-surface",
        "max-[1179px]:absolute max-[1179px]:inset-y-0 max-[1179px]:right-0",
        "max-[1179px]:z-[var(--lf-z-overlay)] max-[1179px]:shadow-pop",
      ].join(" ")}
    >
      <div className="flex h-(--lf-chrome-toolbar) shrink-0 items-center justify-between gap-2 border-b border-line px-3">
        <h2 className="min-w-0 truncate text-sm font-medium text-ink">
          {asset ? asset.fileName : selectedCount > 0 ? `已选 ${selectedCount} 项` : "检查器"}
        </h2>
        <IconButton label="收起检查器" onClick={() => ui.toggleInspector()}>
          <SidebarSimple size={15} />
        </IconButton>
      </div>

      {/* 末尾多留一格：最后一节没有分隔线，内容直接贴着面板底边会显得没写完。 */}
      <div className="min-h-0 flex-1 overflow-y-auto pb-4 scroll-area">
        {asset ? <AssetDetail asset={asset} /> : <BulkDetail count={selectedCount} />}
      </div>
    </aside>
  );
}

function fileExtension(fileName: string): string | null {
  const dot = fileName.lastIndexOf(".");
  if (dot <= 0 || dot === fileName.length - 1) return null;
  return fileName.slice(dot + 1).toUpperCase();
}

function AssetDetail({ asset }: { asset: DemoAsset }) {
  const metadata = useAssetMetadata(asset.id);
  const [copiedPath, setCopiedPath] = useState(false);
  const ext = fileExtension(asset.fileName);

  const copyPath = () => {
    void navigator.clipboard?.writeText(asset.path).then(() => {
      setCopiedPath(true);
      window.setTimeout(() => setCopiedPath(false), 1500);
    });
  };

  return (
    <div className="flex flex-col">
      <section className="border-b border-line p-3">
        <div className="relative overflow-hidden rounded-md border border-line bg-sunken">
          <img
            src={asset.thumbUrl}
            alt=""
            className="aspect-[3/2] w-full object-cover"
            loading="lazy"
            decoding="async"
          />
          {ext ? (
            <span className="lf-tech-badge lf-tile-badge pointer-events-none absolute bottom-1.5 left-1.5 rounded-xs bg-black/65 px-1.5 py-0.5 text-white">
              {ext}
            </span>
          ) : null}
          <TileBadge asset={asset} />
        </div>
        <div className="mt-2.5 flex items-center justify-between gap-2">
          <Rating value={asset.rating} />
          <span className="tabular text-2xs text-ink-3">
            {asset.rating === 0 ? "未评分" : `${asset.rating} 星`}
          </span>
        </div>
      </section>

      <section className="border-b border-line p-3">
        <h3 className="lf-section-label mb-2">拍摄参数</h3>
        {metadata.status === "loading" ? (
          <div className="flex flex-col gap-2">
            <div className="skeleton h-12 rounded-md" />
            {[0, 1, 2].map((i) => (
              <div key={i} className="skeleton h-3 rounded-xs" style={{ width: `${74 - i * 10}%` }} />
            ))}
          </div>
        ) : metadata.status === "error" ? (
          <p className="text-xs leading-relaxed text-ink-3">
            读不到拍摄参数：{metadata.message}
          </p>
        ) : metadata.value ? (
          <>
            {/* 光学曝光参数仪表条：焦距 / 光圈 / 快门 / ISO 一屏扫读 */}
            <div className="mb-3 grid grid-cols-4 divide-x divide-line rounded-md border border-line bg-sunken">
              <ExposureCell
                label="焦距"
                value={metadata.value.focalLengthMm !== null ? `${Math.round(metadata.value.focalLengthMm)}mm` : "—"}
              />
              <ExposureCell
                label="光圈"
                value={metadata.value.aperture !== null ? formatAperture(metadata.value.aperture) : "—"}
              />
              <ExposureCell
                label="快门"
                value={metadata.value.shutter ?? "—"}
              />
              <ExposureCell
                label="ISO"
                value={metadata.value.iso !== null ? String(metadata.value.iso) : "—"}
              />
            </div>

            <Meta>
              <Term>机身</Term>
              <Value>
                {[metadata.value.cameraMake, metadata.value.cameraModel]
                  .filter(Boolean)
                  .join(" ") || "未知"}
              </Value>
              <Term>镜头</Term>
              <Value>{metadata.value.lens ?? "未知"}</Value>
              <Term>位置</Term>
              <Value>
                <span className="tabular">{formatGps(metadata.value.gpsLat, metadata.value.gpsLon)}</span>
              </Value>
            </Meta>
          </>
        ) : null}
      </section>

      <FacesSection asset={asset} />

      <section className="border-b border-line p-3">
        <h3 className="lf-section-label mb-2">文件</h3>
        <Meta>
          <Term>尺寸</Term>
          <Value>
            {asset.width} × {asset.height}
            <span className="text-ink-3"> · {formatMegapixels(asset.width, asset.height)}</span>
          </Value>
          <Term>大小</Term>
          <Value>{formatBytes(asset.bytes)}</Value>
          <Term>拍摄时间</Term>
          <Value>{formatDateTime(asset.takenAt)}</Value>
          <Term>方向</Term>
          <Value>
            {asset.orientation === "square"
              ? "方形"
              : asset.orientation === "landscape"
                ? "横向"
                : "纵向"}
          </Value>
          <Term>路径</Term>
          <Value>
            <span className="flex items-start gap-1.5">
              <span className="selectable min-w-0 flex-1 break-all text-ink-2">{asset.path}</span>
              <button
                type="button"
                onClick={copyPath}
                aria-label={copiedPath ? "已复制路径" : "复制文件路径"}
                title={copiedPath ? "已复制" : "复制路径"}
                className="lf-press mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-ink-3 hover:bg-surface-2 hover:text-ink"
              >
                {copiedPath ? <Check size={12} className="text-success" /> : <Copy size={12} />}
              </button>
            </span>
          </Value>
        </Meta>
      </section>

      {metadata.status === "ready" && metadata.value ? (
        <>
          <section className="border-b border-line p-3">
            <h3 className="lf-section-label mb-2">关键词</h3>
            {metadata.value.keywords.length === 0 ? (
              <p className="text-xs text-ink-3">这张照片还没有关键词</p>
            ) : (
              <ul className="flex flex-wrap gap-1.5">
                {metadata.value.keywords.map((keyword) => (
                  <li
                    key={keyword}
                    className="rounded-full border border-line bg-sunken px-2 py-0.5 text-2xs text-ink-2"
                  >
                    {keyword}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="p-3">
            <h3 className="lf-section-label mb-2">说明</h3>
            <p className="selectable text-xs leading-relaxed whitespace-pre-wrap text-ink-2">
              {metadata.value.caption ?? "还没有说明文字"}
            </p>
          </section>
        </>
      ) : null}
    </div>
  );
}

function ExposureCell({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col items-center px-1 py-2 text-center">
      <span className="tabular max-w-full truncate text-xs font-medium text-ink" title={value}>
        {value}
      </span>
      <span className="mt-0.5 text-2xs text-ink-3">{label}</span>
    </div>
  );
}

function FacesSection({ asset }: { asset: DemoAsset }) {
  const faces = useAssetFaces(asset.id);
  if (faces.status !== "ready" || faces.value.length === 0) return null;

  return (
    <section className="border-b border-line p-3">
      <h3 className="lf-section-label mb-2">
        这张照片里的人
        <span className="tabular ml-1.5 text-ink-3">{faces.value.length}</span>
      </h3>
      <ul className="flex flex-col gap-0.5">
        {faces.value.map((face, index) => (
          <li key={`${face.personId}-${index}`}>
            <button
              type="button"
              onClick={() => ui.openPerson(face.personId)}
              title={`查看 ${face.name ?? "这个人物"} 的全部照片`}
              className="lf-press flex w-full items-center gap-2.5 rounded-md p-1.5 text-left hover:bg-surface-2 active:translate-y-px"
            >
              <span className="block h-8 w-8 shrink-0 overflow-hidden rounded-full border border-line bg-sunken">
                <FaceCrop
                  src={asset.thumbUrl}
                  box={face.box}
                  size={32}
                  aspect={asset.height > 0 ? asset.width / asset.height : 1}
                  fill={0.72}
                />
              </span>
              <span className="min-w-0 flex-1 truncate text-xs text-ink-2">
                {face.name ?? "未命名人物"}
              </span>
              <ArrowRight size={12} className="shrink-0 text-ink-3" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function BulkDetail({ count }: { count: number }) {
  if (count === 0) {
    return (
      <div className="p-4">
        <p className="text-xs leading-relaxed text-ink-2">
          选中一张照片后，这里会呈现它的曝光参数、机身镜头与文件路径。
        </p>
        <ul className="mt-3 flex flex-col gap-1.5 rounded-md border border-line bg-sunken p-2.5 text-2xs text-ink-3">
          <li className="flex items-center justify-between gap-2">
            <span>移动光标</span>
            <span className="flex items-center gap-1">
              <kbd className="lf-kbd">←</kbd>
              <kbd className="lf-kbd">→</kbd>
            </span>
          </li>
          <li className="flex items-center justify-between gap-2">
            <span>标记当前项</span>
            <kbd className="lf-kbd">Space</kbd>
          </li>
          <li className="flex items-center justify-between gap-2">
            <span>打开大图预览</span>
            <span className="text-ink-2">双击照片</span>
          </li>
        </ul>
      </div>
    );
  }

  return (
    <div className="p-4">
      <p className="tabular text-sm font-medium text-ink">已选 {count} 项</p>
      <p className="mt-2 text-xs leading-relaxed text-ink-3">
        批量评分、关键词合并与 XMP 写回会在写入功能交付后出现在这一栏。
      </p>
    </div>
  );
}

function Meta({ children }: { children: ReactNode }) {
  return <dl className="grid grid-cols-[4.5rem_1fr] gap-x-2 gap-y-1.5 text-xs">{children}</dl>;
}

function Term({ children }: { children: ReactNode }) {
  return <dt className="truncate text-ink-3">{children}</dt>;
}

function Value({ children }: { children: ReactNode }) {
  return <dd className="min-w-0 break-words text-ink-2 tabular-nums">{children}</dd>;
}
