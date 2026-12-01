import { useMemo, useState } from "react";
import { Check, PencilSimple, PlayCircle, Stop, UserCircle, UsersThree, Warning } from "@phosphor-icons/react";
import { EmptyState, ErrorState } from "../components/States";
import { Button } from "../components/Button";
import { FaceCrop } from "../components/FaceCrop";
import { assetById, useAssets, useFaceAnalysis, useModels, usePeople } from "../state/library";
import { formatCount } from "../lib/format";
import { ui } from "../state/ui";
import { errorDescription, errorTitle } from "./LibraryView";
import type { FaceAnalysisProgress, ModelEntry, PersonSummary } from "../lib/types";

/** 人物簇的封面尺寸，够看清脸又不会让一屏只剩三张 */
const COVER = 168;

/**
 * 人脸聚类需要识别与嵌入权重，检测器（YuNet）单独不够。
 * 按结构化的 capability 判断，不去匹配 task 的展示文案：
 * 否则 CLIP 的图像编码器会被误认成人脸识别模型。
 */
function faceModel(models: ModelEntry[]): ModelEntry | undefined {
  return models.find((m) => m.capability === "face-embed");
}

/** 检测器是下游：拿到脸之后还要嵌入才能归类。 */
function faceDetector(models: ModelEntry[]): ModelEntry | undefined {
  return models.find((m) => m.capability === "face-detect");
}

export function PeopleView() {
  const people = usePeople();
  // 封面取自图库里的真实缩略图，因此这里要先确保资产列表已加载进索引缓存
  useAssets({ limit: 600, offset: 0, sort: "taken-desc", bucket: null, personId: null, tag: null });
  const models = useModels();
  const analysis = useFaceAnalysis(people.refresh);
  const [renaming, setRenaming] = useState<string | null>(null);

  const recognition = models.status === "ready" ? faceModel(models.value) : undefined;
  const detector = models.status === "ready" ? faceDetector(models.value) : undefined;
  // 「两个权重都在磁盘上」是这个入口存在的前提；缺哪一个，提示条会说清楚。
  const ready = recognition?.status === "ready" && detector?.status === "ready";

  const clusters = useMemo(
    () => (people.status === "ready" ? people.value : []),
    [people],
  );

  if (people.status === "error") {
    return (
      <ErrorState
        title={errorTitle(people.raw)}
        description={errorDescription(people.raw)}
        detail={people.message}
        onRetry={people.reload}
      />
    );
  }

  return (
    <div className="h-full min-h-0 overflow-y-auto scroll-area">
      <div className="mx-auto w-full max-w-[1400px] px-6 py-5">
        <header className="mb-4 flex items-baseline justify-between gap-3">
          <div className="flex items-baseline gap-2.5">
            <h1 className="text-lg font-semibold tracking-tight text-ink">人物</h1>
            {people.status === "ready" ? (
              <span className="tabular text-xs text-ink-3">
                {formatCount(clusters.length)} 个聚类
              </span>
            ) : null}
          </div>
          <p className="text-xs text-ink-3">点击人物卡片查看其全部照片，悬停可重命名。</p>
        </header>

        <AnalysisBar
          progress={analysis.progress}
          error={analysis.error}
          modelsReady={models.status === "ready"}
          model={recognition}
          detector={detector}
          ready={ready}
          onStart={() => void analysis.start()}
          onCancel={() => void analysis.cancel()}
        />

        {people.status === "loading" ? (
          <div className="grid gap-3" style={{ gridTemplateColumns: `repeat(auto-fill, minmax(${COVER}px, 1fr))` }}>
            {Array.from({ length: 12 }, (_, i) => (
              <div key={i} className="skeleton rounded-md" style={{ height: COVER + 44 }} />
            ))}
          </div>
        ) : clusters.length === 0 ? (
          <EmptyState
            icon={<UsersThree size={22} />}
            title="还没有识别出任何人物"
            description={
              ready
                ? "识别权重已经就绪。点上面的「开始识别」，宿主会为每张照片检测人脸、抽取嵌入并聚类。之后可以用「继续识别」增量补上新照片。"
                : "识别需要人脸检测与识别两个权重。先到设置页下载它们，回来再开始；命名与合并都可以在识别完成之后手工纠正。"
            }
            action={
              ready ? (
                <Button
                  variant="primary"
                  icon={<PlayCircle size={16} />}
                  disabled={analysis.progress?.running === true}
                  onClick={() => void analysis.start()}
                >
                  开始识别
                </Button>
              ) : (
                <Button variant="primary" onClick={() => ui.setView("settings")}>
                  去设置
                </Button>
              )
            }
          />
        ) : (
          <div className="grid gap-3" style={{ gridTemplateColumns: `repeat(auto-fill, minmax(${COVER}px, 1fr))` }}>
            {clusters.map((person) => (
              <PersonCard
                key={person.id}
                person={person}
                renaming={renaming === person.id}
                onRename={() => setRenaming(person.id)}
                onDone={() => setRenaming(null)}
                onCommit={(name) => {
                  void analysis.rename(person.id, name).finally(() => setRenaming(null));
                }}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * 人物卡。
 *
 * 封面取自图库里真实的缩略图，而 `coverAssetId` 指向的往往是**整张照片**，
 * 不是人脸裁片——所以封面用 `object-cover` 并且按人脸在照片里的位置做
 * 视觉居中（`objectPosition`）。这比后端另存一份人脸小图要便宜得多，
 * 也是绝大多数本地图库的做法。
 */
function PersonCard({
  person,
  renaming,
  onRename,
  onDone,
  onCommit,
}: {
  person: PersonSummary;
  renaming: boolean;
  onRename(): void;
  onDone(): void;
  onCommit(name: string): void;
}) {
  const cover = person.coverAssetId ? assetById(person.coverAssetId) : null;
  const coverAspect = cover && cover.height > 0 ? cover.width / cover.height : 1;
  const [draft, setDraft] = useState(person.name ?? "");

  if (renaming) {
    return (
      <div className="rounded-md border border-accent-line bg-surface p-2">
        <span className="block w-full overflow-hidden rounded-sm bg-sunken" style={{ height: COVER }}>
          {cover ? (
            <FaceCrop src={cover.thumbUrl} box={person.coverBox} size={COVER} aspect={coverAspect} />
          ) : null}
        </span>
        <input
          autoFocus
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") onCommit(draft);
            if (event.key === "Escape") onDone();
          }}
          placeholder="这个人是谁？"
          aria-label="人物姓名"
          className="control-sm mt-2 w-full border border-line bg-bg px-2 text-sm text-ink outline-none focus:border-accent"
        />
        <div className="mt-2 flex items-center gap-1">
          <Button size="sm" variant="primary" icon={<Check size={14} />} onClick={() => onCommit(draft)}>
            保存
          </Button>
          <Button size="sm" variant="ghost" onClick={onDone}>
            取消
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="group relative">
      <button
        type="button"
        onClick={() => ui.openPerson(person.id)}
        className="flex w-full flex-col items-start rounded-lg border border-line bg-surface p-2 text-left lf-press hover:border-line-strong hover:bg-surface-2 hover:shadow-panel active:translate-y-px"
      >
        <span className="block w-full overflow-hidden rounded-md bg-sunken" style={{ height: COVER }}>
          {cover ? (
            <FaceCrop src={cover.thumbUrl} box={person.coverBox} size={COVER} aspect={coverAspect} />
          ) : (
            <span className="flex h-full w-full items-center justify-center text-ink-3">
              <UserCircle size={28} />
            </span>
          )}
        </span>
        <span
          className={[
            "mt-2 w-full truncate text-sm font-medium",
            person.name ? "text-ink" : "text-ink-2",
          ].join(" ")}
        >
          {person.name ?? "未命名人物"}
        </span>
        <span className="tabular mt-0.5 text-2xs text-ink-3">
          {formatCount(person.faceCount)} 张人脸
          <span className="mx-1 text-ink-disabled">·</span>
          {formatCount(person.assetCount)} 张照片
        </span>
      </button>
      <button
        type="button"
        aria-label={person.name ? `重命名 ${person.name}` : "给这个人物命名"}
        title="重命名"
        onClick={onRename}
        className="lf-press absolute top-3.5 right-3.5 flex h-6 w-6 items-center justify-center rounded-md border border-line-strong bg-popover/90 text-ink opacity-0 shadow-panel backdrop-blur-sm hover:border-accent-line hover:text-accent group-hover:opacity-100 focus-visible:opacity-100"
      >
        <PencilSimple size={13} />
      </button>
    </div>
  );
}

/**
 * 分析控制条。这一条承载三件事，按状态互斥显示：
 *
 * 1. 权重没就位 → ADR-0002 的许可提示（非商用模型必须显式提示）；
 * 2. 分析进行中 → 进度条 + 取消；
 * 3. 空闲 → 「开始 / 继续识别」按钮 + 上次结果的说明。
 */
function AnalysisBar({
  progress,
  error,
  modelsReady,
  model,
  detector,
  ready,
  onStart,
  onCancel,
}: {
  progress: FaceAnalysisProgress | null;
  error: string | null;
  modelsReady: boolean;
  model: ModelEntry | undefined;
  detector: ModelEntry | undefined;
  ready: boolean;
  onStart(): void;
  onCancel(): void;
}) {
  if (!modelsReady) return null;

  if (!ready) {
    return (
      <div className="mb-4 flex items-start gap-3 rounded-md border border-line bg-surface p-3">
        <Warning size={18} className="mt-0.5 shrink-0 text-accent" />
        <div className="min-w-0 flex-1">
          <p className="text-sm text-ink">识别权重未就绪</p>
          <p className="mt-1 text-xs leading-relaxed text-ink-2">
            检测出人脸不等于能把人归到一起，聚类还需要识别与嵌入环节的权重。
            {/*
              license 本身就是一句写给用户看的完整说明（"InsightFace，仅限非商业
              研究用途" / "MIT"），再拼一句"，仅限非商用"只是把同一件事说两遍。
            */}
            {model ? `${model.name}（${model.license}）。` : "注册表里还没有登记识别权重。"}
            {detector
              ? detector.status === "ready"
                ? `${detector.name}（检测器）已就绪。`
                : `${detector.name}（检测器）也还没下完。`
              : "检测器同样需要一个独立权重。"}
          </p>
          <p className="mt-1 text-xs leading-relaxed text-ink-3">
            Lumenfold 不分发任何模型权重：许可光净的在设置里下载，
            许可不光净的只登记元数据、不提供下载入口，由使用者自行下载后放到模型目录。
          </p>
        </div>
        <Button size="sm" variant="secondary" onClick={() => ui.setView("settings")}>
          去设置
        </Button>
      </div>
    );
  }

  if (progress?.running) {
    const percent =
      progress.total > 0 ? Math.min(100, Math.round((progress.done / progress.total) * 100)) : 0;
    return (
      <div className="mb-4 rounded-md border border-line bg-surface p-3">
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <p className="text-sm text-ink">
              正在识别
              <span className="tabular ml-2 text-ink-2">
                {formatCount(progress.done)} / {formatCount(progress.total)}
              </span>
            </p>
            <p className="mt-0.5 text-xs text-ink-3">
              已发现 {formatCount(progress.faces)} 张人脸
              <span className="mx-1">·</span>
              {providerLabel(progress.provider)}
            </p>
          </div>
          <Button size="sm" variant="secondary" icon={<Stop size={14} />} onClick={onCancel}>
            停止
          </Button>
        </div>
        <div
          className="mt-2.5 h-1 overflow-hidden rounded-full bg-surface-3"
          role="progressbar"
          aria-valuenow={percent}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            className="h-full rounded-full bg-accent transition-[width] duration-(--lf-duration) ease-lf"
            style={{ width: `${percent}%` }}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="mb-4 flex items-center gap-3 rounded-md border border-line bg-surface p-3">
      <div className="min-w-0 flex-1">
        <p className="text-sm text-ink">
          {progress?.initialized ? "人脸识别已就绪" : "还没有运行过人脸识别"}
        </p>
        <p className="mt-0.5 text-xs leading-relaxed text-ink-3">
          {progress?.initialized
            ? "「继续识别」只处理新增的照片，已经分析过的会跳过。"
            : "识别在本机完成，照片不会离开你的电脑。第一次跑整个图库需要几分钟。"}
        </p>
        {error ? (
          <p className="mt-1 text-xs leading-relaxed text-danger text-pretty">{error}</p>
        ) : progress?.cancelled ? (
          <p className="mt-1 text-xs leading-relaxed text-ink-2">
            上一次识别被叫停，已经处理完的部分保留着；继续识别会从断点接着跑。
          </p>
        ) : progress?.error ? (
          <p className="mt-1 text-xs leading-relaxed text-danger text-pretty">
            上一次识别没跑完：{progress.error}
          </p>
        ) : null}
      </div>
      <Button
        variant="primary"
        size="sm"
        icon={<PlayCircle size={14} />}
        onClick={onStart}
      >
        {progress?.initialized ? "继续识别" : "开始识别"}
      </Button>
    </div>
  );
}

/** 执行提供者的中文说明。界面不假设 GPU 一定可用，如实显示实际用的那个。 */
function providerLabel(provider: string): string {
  switch (provider) {
    case "directml":
      return "GPU 加速（DirectML）";
    case "mixed":
      return "部分 GPU 加速";
    case "cpu":
      return "CPU";
    default:
      return "正在准备模型";
  }
}
