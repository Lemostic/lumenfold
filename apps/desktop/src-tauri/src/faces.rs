//! 人像识别：YuNet 检测 → 五点对齐 → ArcFace 嵌入 → 贪心聚类。
//!
//! # 管线
//!
//! 1. **解码**：每张照片解到最长边 ≤ [`DETECT_MAX_EDGE`] 的 RGB。JPEG 走
//!    DCT 缩放解码（复用 `thumbnail` 那条路，其余格式全量解码），一张 12MP
//!    的照片不必全部解出 3000 万像素。
//! 2. **检测**：YuNet（`face_detection_yunet_2023mar.onnx`，MIT）。这个导出有
//!    **12 个输出**——cls/obj/bbox/kps 各自按 stride 8/16/32 一组，锚点格子按
//!    行主序铺在 `[H/stride, W/stride]` 上，解码公式与 OpenCV `FaceDetectorYN`
//!    的 `postProcess` 一致（分数是 `sqrt(cls·obj)`，框是 `(c+dx)·stride` 与
//!    `exp(dw)·stride`）。输入是 RGB 0–255、NCHW、H/W 必须是 32 的倍数。
//! 3. **对齐**：YuNet 恰好给出 ArcFace 需要的五个点（右眼/左眼/鼻尖/右嘴角/
//!    左嘴角，图内顺序与 ArcFace 官方模板一一对应）。用 Umeyama 闭式解拟合一
//!    个 2D 相似变换，把脸反算回 112×112 的标准姿态。
//! 4. **嵌入**：ArcFace w600k_r50（经 immich 的镜像分发，InsightFace 许可，
//!    仅限非商用）。输入 RGB、`(x−127.5)/127.5`，输出 512 维，L2 归一化后
//!    量化到 i8 落盘（见 `embedding_b64`）。
//! 5. **聚类**：按检测分数从高到低贪心入簇，与簇质心的余弦相似度 ≥
//!    [`CLUSTER_THRESHOLD`] 即归入，否则自立新簇。重新聚类时按新旧质心的
//!    相似度把用户起的名字带过去——识别重跑不该清空用户的手工命名。
//!
//! # 为什么是显式触发，而不是扫描时自动跑
//!
//! 一次分析要在用户机器上跑几分钟的推理，而且权重本来就不随包分发
//! （ADR-0002）：模型可能还没下载。把它做成和「扫描」「增强」一样的显式任务：
//! 人物页给入口，进度可轮询、可取消，结果落盘、增量续跑。
//!
//! # 进度与取消
//!
//! 与 `enhance` 相同的静态原子量模式：前端轮询 [`face_analysis_progress`]，
//! 取消是协作式的，当前一张处理完才停。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU8, Ordering};
use std::sync::{Mutex, OnceLock};

use image::RgbImage;
use ort::ep::DirectML;
use ort::session::Session;
use ort::value::Tensor;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};

use crate::error::LumenError;
use crate::types::{AssetFace, FaceAnalysisProgress, PersonSummary};

/// 注册表里的模型 id，同时也是落盘文件名（`models::weight_file`）。
pub const DETECT_MODEL_ID: &str = "yunet-face-detect";
pub const EMBED_MODEL_ID: &str = "arcface-face-embed";

/// 检测输入内容区的最长边。
///
/// YuNet 的输入按 32 对齐；640 在小脸召回与推理耗时之间是个好平衡——
/// 再大对几百人量级的图库收益有限，每张照片的解码与推理时间却近似翻倍。
const DETECT_MAX_EDGE: u32 = 640;

/// 检测分数阈值。OpenCV `FaceDetectorYN` 的默认值；在缩略图级别的小脸上
/// 它已经足够保守，再抬会漏掉侧脸。
const SCORE_THRESHOLD: f32 = 0.6;

/// NMS 的 IoU 阈值。OpenCV 同款默认。
const NMS_IOU_THRESHOLD: f32 = 0.3;

/// 参与聚类的最小脸（相对照片长边的比例，约等于检测输入里 20px）。
/// 比这更小的脸放大到 112px 全是糊的，嵌入只会污染聚类，跳过比收录诚实。
const MIN_FACE_NORMALIZED: f32 = 0.03;

/// 同人判定：嵌入余弦相似度阈值。
///
/// ArcFace 的同人对余弦通常落在 0.4–0.8，异人对 < 0.3。0.42 偏保守：
/// 把不同人误合成一簇会动摇用户对整个功能的信任，宁可多留几簇让人工合并。
const CLUSTER_THRESHOLD: f32 = 0.42;

/// 跨次分析携带姓名：新旧簇质心余弦要过这个值才认作同一个人。
/// 它比聚类阈值松——名字继承错一次的代价远小于重跑后全部变回「未命名」。
const NAME_CARRY_THRESHOLD: f32 = 0.55;

/// ArcFace 官方五点模板（112×112），顺序：左眼(图内)、右眼(图内)、鼻尖、
/// 左嘴角(图内)、右嘴角(图内)。与 YuNet 输出的五个点按位对应。
const ARCFACE_TEMPLATE: [[f32; 2]; 5] = [
    [38.2946, 51.6963],
    [73.5318, 51.5014],
    [56.0252, 71.7366],
    [41.5493, 92.3655],
    [70.7299, 92.2041],
];

const PROVIDER_UNLOADED: u8 = 0;
const PROVIDER_CPU: u8 = 1;
const PROVIDER_DIRECTML: u8 = 2;

const PROVIDER_MIXED: u8 = 3;

static RUNNING: AtomicBool = AtomicBool::new(false);
static DONE: AtomicU32 = AtomicU32::new(0);
static TOTAL: AtomicU32 = AtomicU32::new(0);
static FACES: AtomicU32 = AtomicU32::new(0);
static CANCELLED: AtomicBool = AtomicBool::new(false);
static PROVIDER: AtomicU8 = AtomicU8::new(PROVIDER_UNLOADED);
static LAST_ERROR: OnceLock<Mutex<Option<String>>> = OnceLock::new();

/// 一条检测并嵌入完成的人脸记录。
///
/// 几何字段全部是**相对整张照片的归一化坐标**：缩略图 UI 用任意尺寸渲染
/// 都不必再知道原始宽高。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FaceRecord {
    pub asset_id: String,
    /// 检测框 `[x, y, w, h]`，归一化。
    #[serde(rename = "box")]
    pub box_: [f32; 4],
    /// 检测分数 0–1。
    pub score: f32,
    /// 五个关键点，归一化，顺序同 [`ARCFACE_TEMPLATE`]。
    pub landmarks: [[f32; 2]; 5],
    /// ArcFace 嵌入（512 维），L2 归一化后 ×127 量化。见 `embedding_b64`。
    #[serde(with = "embedding_b64")]
    pub embedding: Vec<i8>,
}

/// 一个人 = 一簇脸。`faces` 存的是 `FaceStore::faces` 的下标。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PersonCluster {
    pub id: String,
    pub faces: Vec<usize>,
}

/// 人脸索引的落盘形状。
///
/// 嵌入只在这里存一份：聚类阈值以后要调，名字以后要合并簇，
/// 都依赖「不用重新推理就能重新聚类」。
#[derive(Debug, Default, Serialize, Deserialize)]
pub struct FaceStore {
    version: u32,
    faces: Vec<FaceRecord>,
    clusters: Vec<PersonCluster>,
    names: HashMap<String, String>,
    /// 已经**看过**的资产（包括没有脸的）。没有它，每次重跑都会把
    /// 几千张没有人的照片重新检测一遍——那是最常见的大头。
    analyzed: HashSet<String>,
}

impl FaceStore {
    /// 聚类成员的嵌入质心（归一化平均），供重新聚类时继承姓名。
    fn centroids(&self) -> Vec<(String, Vec<f32>)> {
        self.clusters
            .iter()
            .map(|cluster| {
                let mut sum = vec![0f32; EMBED_DIM];
                for &index in &cluster.faces {
                    let Some(face) = self.faces.get(index) else { continue };
                    let embedding = dequantize(&face.embedding);
                    for (s, v) in sum.iter_mut().zip(embedding.iter()) {
                        *s += v;
                    }
                }
                normalize(&mut sum);
                (cluster.id.clone(), sum)
            })
            .collect()
    }

    /// 依据 `faces` 重建全部簇（贪心、按分数降序），并把 `old_centroids`
    /// 里对得上的姓名带到新簇上。
    ///
    /// 聚类是本模块里唯一把脸组织成「人」的地方——裁剪、重跑、阈值调整
    /// 最后都汇到这里，行为才是一致的。
    fn recluster(&mut self, old_centroids: Vec<(String, Vec<f32>)>) {
        // 分数高的先入簇：簇质心由最可靠的那张脸定调，后面的低分脸往里归。
        let mut order: Vec<usize> = (0..self.faces.len()).collect();
        order.sort_by(|&a, &b| {
            self.faces[b]
                .score
                .partial_cmp(&self.faces[a].score)
                .unwrap_or(std::cmp::Ordering::Equal)
        });

        let mut clusters: Vec<(Vec<f32>, Vec<usize>)> = Vec::new();
        for index in order {
            let embedding = dequantize(&self.faces[index].embedding);
            let mut best: Option<(usize, f32)> = None;
            for (position, (centroid, _)) in clusters.iter().enumerate() {
                let similarity = cosine(&embedding, centroid);
                if similarity >= CLUSTER_THRESHOLD && best.is_none_or(|(_, top)| similarity > top) {
                    best = Some((position, similarity));
                }
            }
            match best {
                Some((position, _)) => {
                    let (centroid, members) = &mut clusters[position];
                    // 增量平均：旧质心按占比缩，再叠上新成员，重新归一。
                    let weight = members.len() as f32;
                    for (c, v) in centroid.iter_mut().zip(embedding.iter()) {
                        *c = *c * (weight / (weight + 1.0)) + v / (weight + 1.0);
                    }
                    normalize(centroid);
                    members.push(index);
                }
                None => clusters.push((embedding, vec![index])),
            }
        }

        self.clusters = clusters
            .into_iter()
            .enumerate()
            .map(|(position, (_, members))| PersonCluster {
                id: format!("c{position}"),
                faces: members,
            })
            .collect();

        // 姓名继承。旧簇 → 新簇按质心余弦一对一配对；对不上的名字随旧簇消失，
        // 用户重新命名即可——硬塞到一个相似度不够的簇里才是真正的错。
        let mut carried: HashMap<String, String> = HashMap::new();
        let mut used: HashSet<String> = HashSet::new();
        for (id, centroid) in self.centroids() {
            let mut best: Option<(f32, &String)> = None;
            for (old_id, old_centroid) in &old_centroids {
                if used.contains(old_id) {
                    continue;
                }
                let similarity = cosine(&centroid, old_centroid);
                if similarity >= NAME_CARRY_THRESHOLD
                    && best.is_none_or(|(top, _)| similarity > top)
                {
                    best = Some((similarity, old_id));
                }
            }
            if let Some((_, old_id)) = best {
                if let Some(name) = self.names.get(old_id) {
                    carried.insert(id, name.clone());
                    used.insert(old_id.clone());
                }
            }
        }
        self.names = carried;
    }

    /// 丢掉已经不在图库里的脸与其「已分析」标记。返回是否真的丢过东西。
    ///
    /// 注意：裁剪会让簇里的下标整体失效，调用方必须在裁剪前取走质心、
    /// 之后立刻（或最终）调用 [`FaceStore::recluster`] 重建。
    fn retain_assets(&mut self, seen: &HashSet<String>) -> bool {
        let before = self.faces.len();
        self.faces.retain(|face| seen.contains(&face.asset_id));
        self.analyzed.retain(|id| seen.contains(id));
        before != self.faces.len()
    }

    fn push_faces(&mut self, records: Vec<FaceRecord>) {
        self.faces.extend(records);
    }


    /// 某个人出现过的全部资产 id。`query_assets` 的 `personId` 过滤用。
    pub fn assets_of(&self, person_id: &str) -> HashSet<String> {
        self.clusters
            .iter()
            .filter(|cluster| cluster.id == person_id)
            .flat_map(|cluster| cluster.faces.iter())
            .filter_map(|&index| self.faces.get(index))
            .map(|face| face.asset_id.clone())
            .collect()
    }

    /// 人物列表。封面取簇里**最大**的那张脸——检测框越大，脸在封面里越清楚。
    ///
    /// `exists` 是当前图库里还在的资产 id。`None` 表示不过滤（给聚类报告用），
    /// `Some` 时封面只会落在还存在的照片上，否则用户会看到一个点不开、
    /// 缩略图也永远转圈的头像。
    pub fn people(&self, exists: Option<&HashSet<String>>) -> Vec<PersonSummary> {
        let mut people: Vec<PersonSummary> = self
            .clusters
            .iter()
            .map(|cluster| {
                let mut assets: HashSet<&str> = HashSet::new();
                let mut cover: Option<(f32, &FaceRecord)> = None;
                for &index in &cluster.faces {
                    let Some(face) = self.faces.get(index) else { continue };
                    if let Some(exists) = exists {
                        if !exists.contains(&face.asset_id) {
                            continue;
                        }
                    }
                    assets.insert(face.asset_id.as_str());
                    let area = face.box_[2] * face.box_[3];
                    if cover.is_none_or(|(best, _)| area > best) {
                        cover = Some((area, face));
                    }
                }
                PersonSummary {
                    id: cluster.id.clone(),
                    name: self.names.get(&cluster.id).cloned(),
                    cover_asset_id: cover.map(|(_, face)| face.asset_id.clone()),
                    cover_box: cover.map(|(_, face)| face.box_),
                    face_count: cluster.faces.len() as u32,
                    asset_count: assets.len() as u32,
                }
            })
            .collect();
        people.sort_by(|a, b| {
            b.asset_count
                .cmp(&a.asset_count)
                .then_with(|| b.face_count.cmp(&a.face_count))
                .then_with(|| a.id.cmp(&b.id))
        });
        people
    }

    /// 一张照片里检测到的所有人（含归属），检查器用。
    pub fn faces_of(&self, asset_id: &str) -> Vec<AssetFace> {
        let mut faces: Vec<(usize, AssetFace)> = Vec::new();
        for cluster in &self.clusters {
            for &index in &cluster.faces {
                let Some(face) = self.faces.get(index) else { continue };
                if face.asset_id != asset_id {
                    continue;
                }
                faces.push((
                    index,
                    AssetFace {
                        person_id: cluster.id.clone(),
                        name: self.names.get(&cluster.id).cloned(),
                        score: face.score,
                        box_: face.box_,
                    },
                ));
            }
        }
        faces.sort_by_key(|(index, _)| *index);
        faces.into_iter().map(|(_, summary)| summary).collect()
    }
}

/// 全局共享的人脸索引，挂在 Tauri 的 managed state 上。
pub type SharedFaces = Mutex<FaceStore>;

const EMBED_DIM: usize = 512;

/* ---------------------------------------------------------------- 引擎缓存 */

struct Engines {
    detector: Session,
    embedder: Session,
    /// 检测模型的输入尺寸 (height, width)。
    detect_size: (u32, u32),
    embed_size: u32,
}

/// 分析一批照片，返回每张照片检测到的人脸。
///
/// 这是 [`analyze_asset`] 的公开入口，给示例程序与端到端验证用：
/// 它们没有 Tauri 的 `AppHandle`，拿不到托管状态，但需要跑真实推理。
/// 引擎在建好之后缓存在进程里，重复调用不会再付一次建模的钱。
pub fn analyze_paths(
    detect_model: &Path,
    embed_model: &Path,
    assets: &[(String, PathBuf)],
) -> Result<Vec<FaceRecord>, LumenError> {
    let cell = engines_cell();
    let mut guard = cell.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if guard.is_none() {
        *guard = Some(build_engines(detect_model, embed_model)?);
    }
    let engines = guard.as_mut().expect("engines were just built");

    let mut out = Vec::new();
    for (asset_id, path) in assets {
        out.extend(analyze_asset(engines, asset_id, path)?);
    }
    Ok(out)
}

/// 把一批人脸记录按真实阈值聚类成人物。
///
/// 与 [`analyze_paths`] 配对，让端到端验证能独立观察「同一批嵌入会聚成几个人」——
/// 聚类阈值是这个功能里最需要能被肉眼核对的一个数字。
pub fn cluster_only(faces: Vec<FaceRecord>) -> Vec<PersonSummary> {
    build_store(faces).people(None)
}

/// 聚类结果连同每一簇的成员照片，端到端验证用。
///
/// 成员照片是「谁是谁」唯一的肉眼证据：一个人物的 `face_count` 对不上
/// 它出现在哪些照片上，聚类就是错的。
pub fn cluster_report(faces: Vec<FaceRecord>) -> Vec<(PersonSummary, Vec<String>)> {
    let store = build_store(faces);
    store
        .people(None)
        .into_iter()
        .map(|person| {
            let mut members: Vec<String> = Vec::new();
            for cluster in store.clusters.iter().filter(|cluster| cluster.id == person.id) {
                for &index in &cluster.faces {
                    let Some(face) = store.faces.get(index) else { continue };
                    if !members.contains(&face.asset_id) {
                        members.push(face.asset_id.clone());
                    }
                }
            }
            (person, members)
        })
        .collect()
}

fn build_store(faces: Vec<FaceRecord>) -> FaceStore {
    let mut store = FaceStore {
        version: 1,
        faces,
        clusters: Vec::new(),
        names: HashMap::new(),
        analyzed: HashSet::new(),
    };
    store.recluster(Vec::new());
    store
}

static ENGINES: OnceLock<Mutex<Option<Engines>>> = OnceLock::new();

fn engines_cell() -> &'static Mutex<Option<Engines>> {
    ENGINES.get_or_init(|| Mutex::new(None))
}

/// DirectML 优先，CPU 兜底，与 `enhance` 同一条规则。
/// `.error_on_failure()` 让 DirectML 初始化失败时响亮地失败，
/// 而不是静默落回 CPU 让界面谎报「GPU 加速」。
fn try_directml(model: &Path) -> Option<Session> {
    let provider = DirectML::default().with_device_id(0).build().error_on_failure();
    let builder = Session::builder().ok()?;
    let builder = builder.with_execution_providers([provider]).ok()?;
    let mut builder = builder;
    builder.commit_from_file(model).ok()
}

fn build_session(model: &Path, what: &str) -> Result<(Session, bool), LumenError> {
    if let Some(session) = try_directml(model) {
        return Ok((session, true));
    }
    let mut builder = Session::builder().map_err(|err| {
        LumenError::unsupported(format!("cannot create an ONNX Runtime session: {err}"))
    })?;
    let session = builder.commit_from_file(model).map_err(|err| {
        LumenError::unsupported(format!("cannot load the {what} model at {}: {err}", model.display()))
    })?;
    Ok((session, false))
}

/// 模型图里声明的输入尺寸，返回 `(height, width)`。`-1`（动态维）回退到
/// [`DETECT_MAX_EDGE`]。
fn session_input_size(session: &Session) -> (u32, u32) {
    use ort::value::ValueType;

    let dims: Vec<i64> = session
        .inputs()
        .first()
        .and_then(|input| match input.dtype() {
            ValueType::Tensor { shape, .. } => Some(shape.iter().copied().collect::<Vec<i64>>()),
            _ => None,
        })
        .unwrap_or_default();
    let dim = |index: usize| -> u32 {
        dims.get(index)
            .copied()
            .filter(|value| *value > 0)
            .map(|value| value as u32)
            .unwrap_or(DETECT_MAX_EDGE)
    };
    (dim(2), dim(3))
}

fn build_engines(detect_path: &Path, embed_path: &Path) -> Result<Engines, LumenError> {
    let (detector, detector_gpu) = build_session(detect_path, "face detection")?;
    let (embedder, embedder_gpu) = build_session(embed_path, "face embedding")?;
    let detect_size = session_input_size(&detector);
    let embed_size = session_input_size(&embedder).0.max(1);
    PROVIDER.store(
        match (detector_gpu, embedder_gpu) {
            (true, true) => PROVIDER_DIRECTML,
            // 一半 GPU 一半 CPU 不是「GPU 加速」，也不该说成 CPU。
            (true, false) | (false, true) => PROVIDER_MIXED,
            (false, false) => PROVIDER_CPU,
        },
        Ordering::Relaxed,
    );
    Ok(Engines {
        detector,
        embedder,
        detect_size,
        embed_size,
    })
}

/* ---------------------------------------------------------------- 进度快照 */

/// 跑完（无论成败）都要把 `running` 落回去，否则界面永远显示「进行中」。
struct RunningGuard;

impl Drop for RunningGuard {
    fn drop(&mut self) {
        RUNNING.store(false, Ordering::Relaxed);
    }
}

fn last_error_slot() -> &'static Mutex<Option<String>> {
    LAST_ERROR.get_or_init(|| Mutex::new(None))
}

fn snapshot(initialized: bool) -> FaceAnalysisProgress {
    FaceAnalysisProgress {
        running: RUNNING.load(Ordering::Relaxed),
        done: DONE.load(Ordering::Relaxed),
        total: TOTAL.load(Ordering::Relaxed),
        cancelled: CANCELLED.load(Ordering::Relaxed),
        faces: FACES.load(Ordering::Relaxed),
        provider: match PROVIDER.load(Ordering::Relaxed) {
            PROVIDER_DIRECTML => "directml".to_string(),
            PROVIDER_MIXED => "mixed".to_string(),
            PROVIDER_CPU => "cpu".to_string(),
            _ => "unloaded".to_string(),
        },
        error: last_error_slot()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone(),
        initialized,
    }
}

/// 取消进行中的分析。当前这张会处理完再停。
pub fn request_cancel() {
    CANCELLED.store(true, Ordering::Relaxed);
}

/* ---------------------------------------------------------------- 命令入口 */

/// 开始一次人像分析（增量：已经有过脸的照片自动跳过）。
///
/// 重复调用是幂等的——已经在跑时直接返回当前进度，不叠加第二个任务。
#[tauri::command]
pub async fn start_face_analysis(app: AppHandle<tauri::Wry>) -> Result<FaceAnalysisProgress, LumenError> {
    if RUNNING.load(Ordering::Relaxed) {
        return Ok(snapshot(store_initialized(&app)));
    }

    let detect_model = crate::models::weight_file(&app, DETECT_MODEL_ID)?;
    let embed_model = crate::models::weight_file(&app, EMBED_MODEL_ID)?;
    for (path, what) in [
        (&detect_model, "人脸检测"),
        (&embed_model, "人脸识别"),
    ] {
        if !path.exists() {
            // 措辞不假设设置页一定有下载按钮：权重也可能由使用者自行放置
            // （ADR-0002 §3 的「用户自备」通道），两种来源都指向设置页。
            return Err(LumenError::not_indexed(format!(
                "{what}的模型还没就位（应位于 {}）。到设置页看它的状态：接受许可后下载，\
                 或者自行获取后放到模型目录。",
                path.display()
            )));
        }
    }

    let assets: Vec<(String, PathBuf)> = {
        let library = app.state::<crate::library::SharedLibrary>();
        let guard = library.lock().expect("library state poisoned");
        if guard.roots.is_empty() {
            return Err(LumenError::no_library("还没有打开图库"));
        }
        guard
            .assets
            .iter()
            .map(|record| (record.id.clone(), record.path.clone()))
            .collect()
    };

    CANCELLED.store(false, Ordering::Relaxed);
    last_error_slot()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .take();

    let progress = snapshot(store_initialized(&app));
    let app = app.clone();
    // 解码 + 推理是分钟级的活，绝不能占异步运行时的线程。
    tauri::async_runtime::spawn_blocking(move || {
        run_analysis(&app, assets, detect_model, embed_model);
    });

    Ok(progress)
}

/// 请当前这次分析停下来。已经在跑的那张会处理完。
#[tauri::command]
pub async fn cancel_face_analysis(app: AppHandle<tauri::Wry>) -> Result<FaceAnalysisProgress, LumenError> {
    request_cancel();
    Ok(snapshot(store_initialized(&app)))
}

/// 分析进度。前端在分析期间轮询它，与扫描、增强的节拍一致。
#[tauri::command]
pub async fn face_analysis_progress(app: AppHandle<tauri::Wry>) -> Result<FaceAnalysisProgress, LumenError> {
    Ok(snapshot(store_initialized(&app)))
}

/// 人物列表。从未跑过分析时返回空列表——「还没跑」不是错误，
/// 由前端拿进度快照去区分该显示哪一种空态。
#[tauri::command]
pub async fn list_people(
    app: AppHandle<tauri::Wry>,
    state: tauri::State<'_, SharedFaces>,
) -> Result<Vec<PersonSummary>, LumenError> {
    // 先拿图库锁取 id 集合并放掉，再拿人脸锁——`query_assets` 也是这个顺序，
    // 反过来就是两个命令并发时的 ABBA 死锁。
    let exists: HashSet<String> = {
        let library = app.state::<crate::library::SharedLibrary>();
        let guard = library.lock().expect("library state poisoned");
        guard.index.keys().cloned().collect()
    };
    let guard = state.lock().expect("face state poisoned");
    Ok(guard.people(Some(&exists)))
}

/// 给一个人命名或改名。名字随聚类继承规则走：重跑识别时按质心相似度带走。
#[tauri::command]
pub async fn rename_person(
    app: AppHandle<tauri::Wry>,
    state: tauri::State<'_, SharedFaces>,
    person_id: String,
    name: String,
) -> Result<PersonSummary, LumenError> {
    let mut guard = state.lock().expect("face state poisoned");
    if !guard.clusters.iter().any(|cluster| cluster.id == person_id) {
        return Err(LumenError::io(format!("unknown person {person_id:?}")));
    }
    let trimmed = name.trim();
    if trimmed.is_empty() {
        guard.names.remove(&person_id);
    } else {
        guard.names.insert(person_id.clone(), trimmed.to_string());
    }
    persist(&app, &guard)?;
    Ok(guard
        .people(None)
        .into_iter()
        .find(|person| person.id == person_id)
        .expect("the cluster was just verified"))
}

/// 一张照片里检测到的人脸（含归属人），检查器用。
#[tauri::command]
pub async fn asset_faces(
    state: tauri::State<'_, SharedFaces>,
    asset_id: String,
) -> Result<Vec<AssetFace>, LumenError> {
    let guard = state.lock().expect("face state poisoned");
    Ok(guard.faces_of(&asset_id))
}

/// 上次分析留下的脸数（全库），给进度快照与人物页头部用。
fn store_initialized<R: Runtime>(app: &AppHandle<R>) -> bool {
    store_file(app).map(|path| path.exists()).unwrap_or(false)
}

fn store_file<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, LumenError> {
    Ok(app
        .path()
        .app_config_dir()
        .map_err(|err| LumenError::io(format!("cannot resolve the config dir: {err}")))?
        .join("faces.json"))
}

/// 启动时把上一次的落盘结果读回内存。任何失败都当「没有索引」处理：
/// 一份读不出来的缓存不值得拦住整个应用。
pub fn restore<R: Runtime>(app: &AppHandle<R>) {
    let Ok(path) = store_file(app) else { return };
    let Ok(body) = std::fs::read_to_string(&path) else { return };
    let parsed: FaceStore = match serde_json::from_str::<FaceStore>(&body) {
        Ok(store) if store.version == 1 => store,
        _ => {
            eprintln!("lumenfold: faces.json is unreadable or outdated; starting over");
            return;
        }
    };
    app.state::<SharedFaces>()
        .lock()
        .expect("face state poisoned")
        .replace(parsed);
}

fn persist<R: Runtime>(app: &AppHandle<R>, store: &FaceStore) -> Result<(), LumenError> {
    let path = store_file(app)?;
    let body = serde_json::to_string(store)
        .map_err(|err| LumenError::io(format!("cannot serialize the face index: {err}")))?;
    std::fs::write(&path, body)
        .map_err(|err| LumenError::io(format!("cannot write {}: {err}", path.display())))
}

impl FaceStore {
    fn replace(&mut self, store: FaceStore) {
        *self = store;
    }
}

/* ---------------------------------------------------------------- 分析主循环 */

fn run_analysis<R: Runtime>(
    app: &AppHandle<R>,
    assets: Vec<(String, PathBuf)>,
    detect_model: PathBuf,
    embed_model: PathBuf,
) {
    RUNNING.store(true, Ordering::Relaxed);
    let _running = RunningGuard;

    if let Err(err) = analysis_inner(app, assets, &detect_model, &embed_model) {
        *last_error_slot()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(err.message().to_string());
    }
}

fn analysis_inner<R: Runtime>(
    app: &AppHandle<R>,
    assets: Vec<(String, PathBuf)>,
    detect_model: &Path,
    embed_model: &Path,
) -> Result<(), LumenError> {
    let cell = engines_cell();
    let mut engine_guard = cell.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if engine_guard.is_none() {
        *engine_guard = Some(build_engines(detect_model, embed_model)?);
    }
    let engines = engine_guard.as_mut().expect("engines were just built");

    let state = app.state::<SharedFaces>();

    // 预处理在短锁内完成：图库裁掉的照片这里同步裁掉，避免索引里留下
    // 指向消失文件的死脸。簇的下标在裁剪后会失效，所以质心先取走，
    // 簇立即重建——分析期间其他命令读到的仍然是一份自洽的索引。
    let (old_centroids, pending) = {
        let mut store_guard = state.lock().expect("face state poisoned");
        let known: HashSet<String> = assets.iter().map(|(id, _)| id.clone()).collect();
        let centroids = store_guard.centroids();
        if store_guard.retain_assets(&known) {
            store_guard.recluster(centroids.clone());
        }
        let pending: Vec<(String, PathBuf)> = assets
            .iter()
            .filter(|(id, _)| !store_guard.analyzed.contains(id))
            .cloned()
            .collect();
        (centroids, pending)
    };

    TOTAL.store(pending.len() as u32, Ordering::Relaxed);
    DONE.store(0, Ordering::Relaxed);
    FACES.store(0, Ordering::Relaxed);

    let mut cancelled = false;
    for (index, (asset_id, path)) in pending.iter().enumerate() {
        if CANCELLED.load(Ordering::Relaxed) {
            cancelled = true;
            break;
        }
        match analyze_asset(engines, asset_id, path) {
            Ok(faces) => {
                // 写入只占住锁一瞬：几分钟的推理绝不能让 list_people 一起陪着卡。
                let mut store_guard = state.lock().expect("face state poisoned");
                FACES.fetch_add(faces.len() as u32, Ordering::Relaxed);
                store_guard.push_faces(faces);
                store_guard.analyzed.insert(asset_id.clone());
            }
            // 单张照片坏掉不该报废整次分析：记日志、照样记「已看过」、继续。
            // 解不出来的照片每次重跑都会再试一次——文件可能已经被换好了。
            Err(err) => {
                eprintln!("lumenfold: face analysis skipped {}: {err}", path.display());
                let mut store_guard = state.lock().expect("face state poisoned");
                store_guard.analyzed.insert(asset_id.clone());
            }
        }
        DONE.store(index as u32 + 1, Ordering::Relaxed);
    }

    let mut store_guard = state.lock().expect("face state poisoned");
    store_guard.recluster(old_centroids);
    persist(app, &store_guard)?;

    if cancelled {
        CANCELLED.store(true, Ordering::Relaxed);
    }
    Ok(())
}

/// 一张照片：解码 → 检测 → 逐脸对齐嵌入。
fn analyze_asset(
    engines: &mut Engines,
    asset_id: &str,
    path: &Path,
) -> Result<Vec<FaceRecord>, LumenError> {
    let content = decode_for_detection(path)?;
    let (content_w, content_h) = content.dimensions();
    if content_w == 0 || content_h == 0 {
        return Ok(Vec::new());
    }
    let longest = content_w.max(content_h) as f32;

    let detections = detect_faces(engines, &content)?;
    let mut records = Vec::new();
    for face in detections {
        let [x, y, w, h] = face.box_;
        // 小脸跳过：检出但不入库，聚类里少一份噪声。
        if w.min(h) / longest < MIN_FACE_NORMALIZED {
            continue;
        }
        let crop = warp_to_template(&content, &face.landmarks, engines.embed_size);
        let embedding = embed(engines, &crop)?;
        records.push(FaceRecord {
            asset_id: asset_id.to_string(),
            box_: [x / content_w as f32, y / content_h as f32, w / content_w as f32, h / content_h as f32],
            score: face.score,
            landmarks: face
                .landmarks
                .map(|point| [point[0] / content_w as f32, point[1] / content_h as f32]),
            embedding,
        });
    }
    Ok(records)
}

/* ---------------------------------------------------------------- 图像解码 */

/// 把照片解到**长边** ≤ [`DETECT_MAX_EDGE`] 的 RGB。
///
/// 统一走 `thumbnail::encode`：那条路已经把 JPEG 的 DCT 缩放解码、HEIC 的
/// WIC 解码、带 alpha 的 PNG 全部处理好了，人脸分析没有理由再养一套格式
/// 分发。中间那次 JPEG q80 重编码对检测和对齐不可见。
///
/// # 为什么还要再缩一次
///
/// `thumbnail::encode` 的目标宽度语义是按**宽度**缩（见 `thumbnail::fit`），
/// 一张 3:4 的竖构图会得到 640×853 这样的图——宽度合规，长边不是。
/// 而检测要的是长边有界：640×1454 再压进 640×640 的画布，人脸会被纵向
/// 压扁 2.3 倍，landmark 的几何直接失真，对齐出来的脸是错的。
fn decode_for_detection(path: &Path) -> Result<RgbImage, LumenError> {
    let thumb = crate::thumbnail::encode(path, DETECT_MAX_EDGE)?;
    let decoded = image::load_from_memory(&thumb.bytes)
        .map_err(|err| LumenError::unsupported(format!("cannot decode the thumbnail: {err}")))?
        .to_rgb8();

    let (width, height) = decoded.dimensions();
    let longest = width.max(height);
    if longest <= DETECT_MAX_EDGE || longest == 0 {
        return Ok(decoded);
    }
    let scale = DETECT_MAX_EDGE as f32 / longest as f32;
    Ok(image::imageops::resize(
        &decoded,
        ((width as f32 * scale).round() as u32).max(1),
        ((height as f32 * scale).round() as u32).max(1),
        image::imageops::FilterType::Triangle,
    ))
}

/* ---------------------------------------------------------------- YuNet 检测 */

struct RawFace {
    /// 内容区像素坐标。
    box_: [f32; 4],
    score: f32,
    landmarks: [[f32; 2]; 5],
}

/// 检测一张内容图。返回的坐标在**内容图**的像素空间里。
fn detect_faces(engines: &mut Engines, content: &RgbImage) -> Result<Vec<RawFace>, LumenError> {
    // `detect_size` 是 (height, width)，与 NCHW 的第 2/3 维对应。
    let (model_h, model_w) = engines.detect_size;
    let (input, scale_x, scale_y) = detection_tensor(content, model_w, model_h);
    let tensor = Tensor::from_array((vec![1usize, 3, model_h as usize, model_w as usize], input))
        .map_err(|err| LumenError::unsupported(format!("cannot build the detection input: {err}")))?;
    let outputs = engines
        .detector
        .run(ort::inputs![tensor])
        .map_err(|err| LumenError::unsupported(format!("face detection inference failed: {err}")))?;

    // 解码出来的是**模型空间**坐标；先换回内容空间，再做 NMS 与裁剪，
    // 后面每一步（归一化、小脸过滤、对齐）就都只用一种坐标系。
    let mut faces: Vec<RawFace> = Vec::new();
    for stride in [8u32, 16, 32] {
        let cls = extract(&outputs, &format!("cls_{stride}"))?;
        let obj = extract(&outputs, &format!("obj_{stride}"))?;
        let bbox = extract(&outputs, &format!("bbox_{stride}"))?;
        let kps = extract(&outputs, &format!("kps_{stride}"))?;
        faces.extend(decode_stride(&cls, &obj, &bbox, &kps, stride, model_w, model_h));
    }
    for face in &mut faces {
        face.box_[0] *= scale_x;
        face.box_[1] *= scale_y;
        face.box_[2] *= scale_x;
        face.box_[3] *= scale_y;
        for point in &mut face.landmarks {
            point[0] *= scale_x;
            point[1] *= scale_y;
        }
    }

    let (content_w, content_h) = (content.width() as f32, content.height() as f32);
    let mut faces = nms(faces, NMS_IOU_THRESHOLD);
    for face in &mut faces {
        face.box_[0] = face.box_[0].clamp(0.0, content_w);
        face.box_[1] = face.box_[1].clamp(0.0, content_h);
        face.box_[2] = face.box_[2].min(content_w - face.box_[0]).max(1.0);
        face.box_[3] = face.box_[3].min(content_h - face.box_[1]).max(1.0);
        for point in &mut face.landmarks {
            point[0] = point[0].clamp(0.0, content_w);
            point[1] = point[1].clamp(0.0, content_h);
        }
    }
    Ok(faces)
}

/// 把内容图**拉伸**到模型输入尺寸，返回 NCHW 的 f32（RGB，0–255）
/// 以及**模型空间 → 内容空间**的换算比例。
///
/// # 为什么是拉伸而不是保持比例 + 补边
///
/// YuNet 的训练预处理就是把整张图直接 resize 成正方形：WIDER FACE 上什么
/// 长宽比都有，人脸被拉伸本来就是训练分布的一部分。而「保持比例、贴一角、
/// 其余填零」会让模型看到大片训练时从未见过的黑边，小脸上尤其容易出假阳性。
///
/// 代价是检测坐标活在**模型空间**里，调用方必须用返回的比例换算回去——
/// 少了这一步，框和关键点的几何就会被输入的长宽比悄悄改掉，
/// 而「检测看起来是对的、聚类却认不出同一个人」正是那个 bug 的样子。
fn detection_tensor(content: &RgbImage, model_w: u32, model_h: u32) -> (Vec<f32>, f32, f32) {
    let resized = if (content.width(), content.height()) == (model_w, model_h) {
        content.clone()
    } else {
        image::imageops::resize(content, model_w, model_h, image::imageops::FilterType::Triangle)
    };

    let mut out = vec![0f32; (3 * model_w * model_h) as usize];
    for channel in 0..3usize {
        let plane = channel * (model_w as usize) * (model_h as usize);
        for y in 0..model_h {
            let row = plane + (y * model_w) as usize;
            for x in 0..model_w {
                out[row + x as usize] = resized.get_pixel(x, y)[channel] as f32;
            }
        }
    }
    (
        out,
        content.width() as f32 / model_w as f32,
        content.height() as f32 / model_h as f32,
    )
}

/// 一个 stride 头的解码，与 OpenCV `FaceDetectorYNImpl::postProcess` 一致。
fn decode_stride(
    cls: &[f32],
    obj: &[f32],
    bbox: &[f32],
    kps: &[f32],
    stride: u32,
    model_w: u32,
    model_h: u32,
) -> Vec<RawFace> {
    let cols = (model_w / stride) as usize;
    let rows = (model_h / stride) as usize;
    let count = rows * cols;
    if cls.len() < count || obj.len() < count || bbox.len() < count * 4 || kps.len() < count * 10 {
        return Vec::new();
    }

    let mut faces = Vec::new();
    for index in 0..count {
        let score = (cls[index].clamp(0.0, 1.0) * obj[index].clamp(0.0, 1.0)).sqrt();
        if score < SCORE_THRESHOLD {
            continue;
        }
        let (row, col) = (index / cols, index % cols);
        let cx = (col as f32 + bbox[index * 4]) * stride as f32;
        let cy = (row as f32 + bbox[index * 4 + 1]) * stride as f32;
        let width = bbox[index * 4 + 2].exp() * stride as f32;
        let height = bbox[index * 4 + 3].exp() * stride as f32;
        let mut landmarks = [[0f32; 2]; 5];
        for (point, n) in landmarks.iter_mut().zip(0..5usize) {
            point[0] = (kps[index * 10 + 2 * n] + col as f32) * stride as f32;
            point[1] = (kps[index * 10 + 2 * n + 1] + row as f32) * stride as f32;
        }
        faces.push(RawFace {
            box_: [cx - width / 2.0, cy - height / 2.0, width, height],
            score,
            landmarks,
        });
    }
    faces
}

fn extract(outputs: &ort::session::SessionOutputs<'_>, name: &str) -> Result<Vec<f32>, LumenError> {
    let value = outputs
        .get(name)
        .ok_or_else(|| LumenError::unsupported(format!("the detection model has no output {name:?}")))?;
    let (_, data) = value
        .try_extract_tensor::<f32>()
        .map_err(|err| LumenError::unsupported(format!("cannot read the output {name:?}: {err}")))?;
    Ok(data.to_vec())
}

fn iou(a: &[f32; 4], b: &[f32; 4]) -> f32 {
    let x1 = a[0].max(b[0]);
    let y1 = a[1].max(b[1]);
    let x2 = (a[0] + a[2]).min(b[0] + b[2]);
    let y2 = (a[1] + a[3]).min(b[1] + b[3]);
    let inter = (x2 - x1).max(0.0) * (y2 - y1).max(0.0);
    let union = a[2] * a[3] + b[2] * b[3] - inter;
    if union <= 0.0 {
        0.0
    } else {
        inter / union
    }
}

/// 按分数降序的贪心 NMS。
fn nms(mut faces: Vec<RawFace>, threshold: f32) -> Vec<RawFace> {
    faces.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
    let mut kept: Vec<RawFace> = Vec::new();
    'outer: for face in faces {
        for kept_face in &kept {
            if iou(&face.box_, &kept_face.box_) > threshold {
                continue 'outer;
            }
        }
        kept.push(face);
    }
    kept
}

/* ---------------------------------------------------------------- 对齐与嵌入 */

/// 由 5 组对应点解 2D 相似变换 `dst ≈ s·R·src + t`（Umeyama 闭式解，不含镜像）。
///
/// 返回 `(a11, a12, a21, a22, tx, ty)`：`dst = A·src + t`。
/// 两边都以质心为中心做最小二乘，θ 取 `atan2(Σcross, Σdot)`，
/// scale 取 `√(dot² + cross²)/Σ|a|²`——这是使 Σ‖b − sRθa‖² 最小的解析解。
fn similarity_transform(src: &[[f32; 2]; 5], dst: &[[f32; 2]; 5]) -> [f32; 6] {
    let mean = |points: &[[f32; 2]; 5]| -> [f32; 2] {
        let mut sum = [0f32; 2];
        for point in points {
            sum[0] += point[0];
            sum[1] += point[1];
        }
        [sum[0] / 5.0, sum[1] / 5.0]
    };
    let mean_src = mean(src);
    let mean_dst = mean(dst);

    let mut dot = 0f32;
    let mut cross = 0f32;
    let mut norm_src = 0f32;
    for (a, b) in src.iter().zip(dst.iter()) {
        let ax = a[0] - mean_src[0];
        let ay = a[1] - mean_src[1];
        let bx = b[0] - mean_dst[0];
        let by = b[1] - mean_dst[1];
        dot += ax * bx + ay * by;
        cross += ax * by - ay * bx;
        norm_src += ax * ax + ay * ay;
    }
    let theta = cross.atan2(dot);
    let scale = (dot * dot + cross * cross).sqrt() / norm_src.max(f32::EPSILON);
    let (sin, cos) = theta.sin_cos();

    // A = s·R(θ)；t = mean_dst − A·mean_src
    let a11 = scale * cos;
    let a12 = -scale * sin;
    let a21 = scale * sin;
    let a22 = scale * cos;
    [
        a11,
        a12,
        a21,
        a22,
        mean_dst[0] - a11 * mean_src[0] - a12 * mean_src[1],
        mean_dst[1] - a21 * mean_src[0] - a22 * mean_src[1],
    ]
}

/// 把一张脸按五点相似变换反算回 ArcFace 的 112×112 标准姿态。
///
/// 逐输出像素反算源坐标、双线性采样：112×112 只有四万像素，不值得引入
/// 一套通用的 affine warp。越界按边缘复制——脸框偶尔贴着照片边缘，
/// 填黑会在嵌入里掺入一块不存在的黑色。
fn warp_to_template(source: &RgbImage, landmarks: &[[f32; 2]; 5], out_size: u32) -> RgbImage {
    let m = similarity_transform(landmarks, &ARCFACE_TEMPLATE);
    // 逆矩阵：det = a11·a22 − a12·a21
    let det = m[0] * m[3] - m[1] * m[2];
    let det = if det.abs() < f32::EPSILON { 1.0 } else { det };
    let (iw, ih) = (source.width() as i64, source.height() as i64);
    let mut out = RgbImage::new(out_size, out_size);

    for y in 0..out_size {
        let dy = y as f32 + 0.5 - m[5];
        for x in 0..out_size {
            let dx = x as f32 + 0.5 - m[4];
            let sx = (m[3] * dx - m[1] * dy) / det;
            let sy = (-m[2] * dx + m[0] * dy) / det;

            let x0 = sx.floor() as i64;
            let y0 = sy.floor() as i64;
            let fx = sx - x0 as f32;
            let fy = sy - y0 as f32;
            let sample = |px: i64, py: i64| -> [u8; 3] {
                let px = px.clamp(0, iw - 1) as u32;
                let py = py.clamp(0, ih - 1) as u32;
                source.get_pixel(px, py).0
            };
            let p00 = sample(x0, y0);
            let p10 = sample(x0 + 1, y0);
            let p01 = sample(x0, y0 + 1);
            let p11 = sample(x0 + 1, y0 + 1);
            let mut pixel = [0u8; 3];
            for channel in 0..3 {
                let top = p00[channel] as f32 * (1.0 - fx) + p10[channel] as f32 * fx;
                let bottom = p01[channel] as f32 * (1.0 - fx) + p11[channel] as f32 * fx;
                pixel[channel] = (top * (1.0 - fy) + bottom * fy).round().clamp(0.0, 255.0) as u8;
            }
            out.put_pixel(x, y, image::Rgb(pixel));
        }
    }
    out
}

/// ArcFace 推理：RGB、`(x−127.5)/127.5`、NCHW；输出 L2 归一化后量化到 i8。
fn embed(engines: &mut Engines, face: &RgbImage) -> Result<Vec<i8>, LumenError> {
    let size = engines.embed_size;
    let mut input = vec![0f32; (3 * size * size) as usize];
    for channel in 0..3usize {
        let plane = channel * (size as usize) * (size as usize);
        for y in 0..size {
            let row = plane + (y * size) as usize;
            for x in 0..size {
                input[row + x as usize] =
                    (face.get_pixel(x, y)[channel] as f32 - 127.5) / 127.5;
            }
        }
    }

    let tensor = Tensor::from_array((vec![1usize, 3, size as usize, size as usize], input))
        .map_err(|err| LumenError::unsupported(format!("cannot build the embedding input: {err}")))?;
    let outputs = engines
        .embedder
        .run(ort::inputs![tensor])
        .map_err(|err| LumenError::unsupported(format!("face embedding inference failed: {err}")))?;
    let (_, data) = outputs[0]
        .try_extract_tensor::<f32>()
        .map_err(|err| LumenError::unsupported(format!("cannot read the embedding: {err}")))?;
    if data.len() < EMBED_DIM {
        return Err(LumenError::unsupported(format!(
            "the embedding model returned {} values, expected {EMBED_DIM}",
            data.len()
        )));
    }

    let mut embedding = data[..EMBED_DIM].to_vec();
    normalize(&mut embedding);
    Ok(quantize(&embedding))
}

/* ---------------------------------------------------------------- 向量工具 */

/// L2 归一化（就地）。零向量保持为零——`dequantize` 只会遇到归一化过的值，
/// 这里只是防守。
fn normalize(vector: &mut [f32]) {
    let norm = vector.iter().map(|v| v * v).sum::<f32>().sqrt();
    if norm > f32::EPSILON {
        for value in vector.iter_mut() {
            *value /= norm;
        }
    }
}

/// 归一化向量的余弦相似度。
fn cosine(a: &[f32], b: &[f32]) -> f32 {
    a.iter().zip(b.iter()).map(|(x, y)| x * y).sum::<f32>()
}

/// 嵌入量化：L2 归一化后的分量落在 [-1,1]，×127 塞进 i8。
///
/// 量化误差的 RMS 约 0.006（对 512 维归一化向量），聚类阈值是 0.42——
/// 换来每张脸 512 字节而不是 2 KB，1 万张脸的落盘差出十几 MB。
fn quantize(vector: &[f32]) -> Vec<i8> {
    vector
        .iter()
        .map(|v| (v * 127.0).round().clamp(-127.0, 127.0) as i8)
        .collect()
}

fn dequantize(vector: &[i8]) -> Vec<f32> {
    vector.iter().map(|v| *v as f32 / 127.0).collect()
}

/// 嵌入在落盘 JSON 里存成 base64——512 个十进制数要 1.5 KB，
/// base64 只要 683 字节，而且不引入任何新依赖。
mod embedding_b64 {
    use serde::{Deserialize, Deserializer, Serializer};

    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

    pub fn serialize<S: Serializer>(vector: &Vec<i8>, serializer: S) -> Result<S::Ok, S::Error> {
        let mut out = String::with_capacity(vector.len().div_ceil(3) * 4);
        for chunk in vector.chunks(3) {
            let b0 = chunk[0] as u32;
            let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
            let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
            let triple = ((b0 as u32 & 0xFF) << 16) | ((b1 as u32 & 0xFF) << 8) | (b2 as u32 & 0xFF);
            out.push(ALPHABET[(triple >> 18) as usize & 63] as char);
            out.push(ALPHABET[(triple >> 12) as usize & 63] as char);
            out.push(if chunk.len() > 1 { ALPHABET[(triple >> 6) as usize & 63] as char } else { '=' });
            out.push(if chunk.len() > 2 { ALPHABET[triple as usize & 63] as char } else { '=' });
        }
        serializer.serialize_str(&out)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Vec<i8>, D::Error> {
        let text = String::deserialize(deserializer)?;
        let mut out = Vec::with_capacity(text.len() / 4 * 3);
        let mut buffer = 0u32;
        let mut bits = 0u32;
        for byte in text.bytes() {
            if byte == b'=' {
                break;
            }
            let value = match ALPHABET.iter().position(|&c| c == byte) {
                Some(position) => position as u32,
                None => return Err(serde::de::Error::custom("invalid base64 byte in embedding")),
            };
            buffer = (buffer << 6) | value;
            bits += 6;
            if bits >= 8 {
                bits -= 8;
                out.push(((buffer >> bits) & 0xFF) as u8 as i8);
            }
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 相似变换的往返：随机生成一个旋转 + 缩放 + 平移，把模板点变换过去，
    /// 拟合出的矩阵必须把变换还原到浮点误差以内。
    #[test]
    fn similarity_transform_recovers_a_known_mapping() {
        let theta = 0.7f32;
        let scale = 1.8f32;
        let offset = [3.0f32, -2.0];
        let transform = |point: [f32; 2]| -> [f32; 2] {
            [
                scale * (theta.cos() * point[0] - theta.sin() * point[1]) + offset[0],
                scale * (theta.sin() * point[0] + theta.cos() * point[1]) + offset[1],
            ]
        };
        let src = ARCFACE_TEMPLATE;
        let dst: Vec<[f32; 2]> = src.iter().map(|&point| transform(point)).collect();
        let dst: &[[f32; 2]; 5] = dst.as_slice().try_into().expect("5 points");

        let m = similarity_transform(&src, dst);
        for (original, expected) in src.iter().zip(dst.iter()) {
            let mapped = [
                m[0] * original[0] + m[1] * original[1] + m[4],
                m[2] * original[0] + m[3] * original[1] + m[5],
            ];
            assert!((mapped[0] - expected[0]).abs() < 1e-3, "{mapped:?} vs {expected:?}");
            assert!((mapped[1] - expected[1]).abs() < 1e-3, "{mapped:?} vs {expected:?}");
        }
    }

    /// 恒等映射要还原成单位矩阵：没有旋转、没有缩放、没有平移。
    #[test]
    fn similarity_transform_is_identity_for_identical_points() {
        let m = similarity_transform(&ARCFACE_TEMPLATE, &ARCFACE_TEMPLATE);
        assert!((m[0] - 1.0).abs() < 1e-5);
        assert!((m[1]).abs() < 1e-5);
        assert!((m[2]).abs() < 1e-5);
        assert!((m[3] - 1.0).abs() < 1e-5);
        assert!((m[4]).abs() < 1e-3);
        assert!((m[5]).abs() < 1e-3);
    }

    /// 五点对应关系不能弄反：YuNet 输出的 [右眼, 左眼, 鼻尖, 右嘴角, 左嘴角]
    /// 与 ArcFace 模板按位对应。正确对应时拟合残差只有检测噪声那么大；一旦
    /// 左右眼对调（等价于要求一个镜像），不含反射的相似变换拟合不动它，
    /// 残差会大一个数量级。
    #[test]
    fn similarity_transform_residual_distinguishes_mirrored_correspondence() {
        let fit_error = |src: &[[f32; 2]; 5]| -> f32 {
            let m = similarity_transform(src, &ARCFACE_TEMPLATE);
            src.iter()
                .zip(ARCFACE_TEMPLATE.iter())
                .map(|(point, expected)| {
                    let mapped = [
                        m[0] * point[0] + m[1] * point[1] + m[4],
                        m[2] * point[0] + m[3] * point[1] + m[5],
                    ];
                    ((mapped[0] - expected[0]).powi(2) + (mapped[1] - expected[1]).powi(2)).sqrt()
                })
                .fold(0.0f32, f32::max)
        };

        // 正常的人脸五点（模板加一点检测噪声）。
        let natural: [[f32; 2]; 5] = ARCFACE_TEMPLATE.map(|point| [point[0] + 1.3, point[1] - 0.8]);
        assert!(
            fit_error(&natural) < 2.0,
            "正确对应的残差应该只有检测噪声那么大: {}",
            fit_error(&natural)
        );

        // 左右对调：等价于一个镜像，只能用旋转硬凑，残差必然远大于噪声。
        let swapped: [[f32; 2]; 5] = [
            ARCFACE_TEMPLATE[1],
            ARCFACE_TEMPLATE[0],
            ARCFACE_TEMPLATE[2],
            ARCFACE_TEMPLATE[4],
            ARCFACE_TEMPLATE[3],
        ];
        assert!(
            fit_error(&swapped) > 20.0,
            "镜像对应的残差应该大到一眼看出: {}",
            fit_error(&swapped)
        );
    }

    /// 检测输入的两件事必须同时成立：NCHW 的像素布局，以及
    /// **模型空间 → 内容空间**的比例。
    ///
    /// 这条用例钉住的是一个真实发生过的 bug：解码出来的坐标活在模型空间里，
    /// 而调用方拿内容尺寸去归一化。非正方形内容（这里 320×160）会因此被
    /// 悄悄改掉宽高比，框看着还对、关键点已经变形，对齐出来的脸是错的——
    /// 表现就是「检测一切正常，聚类认不出同一个人」。
    #[test]
    fn detection_tensor_keeps_pixels_in_place_and_reports_the_inverse_scale() {
        let mut content = RgbImage::new(320, 160);
        // 一块已知色块（不是单个像素：resize 的插值会把孤点摊开，
        // 那是重采样的正常行为，不是要测的东西）。
        for y in 20..40 {
            for x in 10..30 {
                content.put_pixel(x, y, image::Rgb([255, 0, 0]));
            }
        }

        let (out, scale_x, scale_y) = detection_tensor(&content, 640, 640);

        // 比例：模型空间 → 内容空间，非等比内容必须给出两个不同的比例。
        assert!((scale_x - 0.5).abs() < 1e-6, "scale_x = {scale_x}");
        assert!((scale_y - 0.25).abs() < 1e-6, "scale_y = {scale_y}");

        // 布局：NCHW。色块中心 (20, 30) 映射到模型空间 (40, 120)：
        // R 平面为 255，G/B 平面为 0。位置错了这里立刻就能看出来。
        let plane = 640 * 640;
        let index = 120 * 640 + 40;
        assert_eq!(out[index], 255.0, "R 通道的位置不对");
        assert_eq!(out[plane + index], 0.0, "G 通道的位置不对");
        assert_eq!(out[2 * plane + index], 0.0, "B 通道的位置不对");
        assert_eq!(out.len(), 3 * plane);
    }

    /// 内容图已经就是模型输入尺寸时不能多缩一次——那会白付一次重采样，
    /// 而在小图上重采样两次是会看得出来的。
    #[test]
    fn detection_tensor_passes_through_when_sizes_already_match() {
        let mut content = RgbImage::new(640, 640);
        content.put_pixel(3, 7, image::Rgb([9, 8, 7]));
        let (out, scale_x, scale_y) = detection_tensor(&content, 640, 640);
        assert!((scale_x - 1.0).abs() < 1e-6);
        assert!((scale_y - 1.0).abs() < 1e-6);
        let index = 7 * 640 + 3;
        assert_eq!(out[index], 9.0);
        assert_eq!(out[640 * 640 + index], 8.0);
        assert_eq!(out[2 * 640 * 640 + index], 7.0);
    }

    /// 解码公式对着 OpenCV 的实现逐项验证：一个 2×1 的 stride-8 网格，
    /// 把已知的 bbox/kps 值摆进去，出来的框和关键点必须是同一个东西。
    #[test]
    fn decode_stride_matches_the_opencv_formula() {
        // 64x8 的输入 → stride 8 时 8x1 的网格（cols=8, rows=1）。
        let cols = 8usize;
        let rows = 1usize;
        let count = cols * rows;
        let mut cls = vec![0f32; count];
        let mut obj = vec![0f32; count];
        let mut bbox = vec![0f32; count * 4];
        let mut kps = vec![0f32; count * 10];

        // idx=3 → row 0, col 3。cls/obj 给 0.9 → score = 0.9。
        cls[3] = 0.9;
        obj[3] = 0.9;
        bbox[3 * 4..3 * 4 + 4].copy_from_slice(&[0.25, -0.5, (2.0f32).ln(), 0.0]);
        kps[3 * 10..3 * 10 + 10].copy_from_slice(&[0.5, 0.25, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]);

        let faces = decode_stride(&cls, &obj, &bbox, &kps, 8, 64, 8);
        assert_eq!(faces.len(), 1);
        let face = &faces[0];
        // cx = (3 + 0.25)*8 = 26, cy = (0 - 0.5)*8 = -4, w = exp(ln2)*8 = 16, h = 8
        assert_eq!(face.box_, [26.0 - 8.0, -4.0 - 4.0, 16.0, 8.0]);
        assert!((face.score - 0.9).abs() < 1e-6);
        // kps[0] = (0.5 + 3)*8 = 28, kps[1] = (0.25 + 0)*8 = 2
        assert_eq!(face.landmarks[0], [28.0, 2.0]);
    }

    /// 低于阈值的格子不出脸。
    #[test]
    fn decode_stride_respects_the_score_threshold() {
        let count = 4usize;
        let cls = vec![0.5f32; count];
        let obj = vec![0.5f32; count]; // score = 0.5 < 0.6
        let bbox = vec![0f32; count * 4];
        let kps = vec![0f32; count * 10];
        let faces = decode_stride(&cls, &obj, &bbox, &kps, 8, 16, 16);
        assert!(faces.is_empty());
    }

    #[test]
    fn nms_keeps_the_highest_score_and_suppresses_overlap() {
        let face = |x: f32, score: f32| RawFace {
            box_: [x, 0.0, 10.0, 10.0],
            score,
            landmarks: [[0.0; 2]; 5],
        };
        let kept = nms(vec![face(0.0, 0.7), face(1.0, 0.9), face(50.0, 0.5)], 0.3);
        assert_eq!(kept.len(), 2, "重叠的低分框要被压掉，不重叠的要保留");
        assert_eq!(kept[0].score, 0.9);
        assert_eq!(kept[1].score, 0.5);
    }

    #[test]
    fn iou_of_disjoint_boxes_is_zero() {
        let a = [0.0, 0.0, 10.0, 10.0];
        let b = [100.0, 100.0, 10.0, 10.0];
        assert_eq!(iou(&a, &b), 0.0);
        assert!((iou(&a, &[5.0, 5.0, 10.0, 10.0]) - 25.0 / 175.0).abs() < 1e-6);
    }

    #[test]
    fn quantize_round_trips_within_quantization_error() {
        let mut original = vec![0f32; EMBED_DIM];
        for (i, value) in original.iter_mut().enumerate() {
            *value = ((i as f32 * 0.37).sin()) * 0.7;
        }
        let mut normalized = original.clone();
        normalize(&mut normalized);
        let restored = dequantize(&quantize(&normalized));
        let similarity = cosine(&normalized, &restored);
        assert!(similarity > 0.999, "量化损失过大: {similarity}");
    }

    #[test]
    fn cosine_of_orthogonal_vectors_is_zero() {
        let a = vec![1.0f32, 0.0];
        let b = vec![0.0f32, 1.0];
        assert!(cosine(&a, &b).abs() < 1e-6);
    }

    /// base64 往返必须无损，包括 i8 的负数区间，而且要显著小于十进制数组。
    #[test]
    fn embedding_base64_round_trips() {
        let mut vector = vec![0i8; 512];
        for (i, value) in vector.iter_mut().enumerate() {
            *value = ((i as i32 * 13 % 255) - 128) as i8;
        }
        let json = serde_json::to_string(&EmbeddingFixture { embedding: vector.clone() }).unwrap();
        let back: EmbeddingFixture = serde_json::from_str(&json).unwrap();
        assert_eq!(back.embedding, vector);
        assert!(json.len() < 900, "base64 应显著小于十进制数组: {}", json.len());
    }

    #[derive(serde::Serialize, serde::Deserialize)]
    struct EmbeddingFixture {
        #[serde(with = "embedding_b64")]
        embedding: Vec<i8>,
    }

    /// 聚类：两个明显分离的群 + 一个低分噪声脸 → 两个簇；分数最高者定簇心。
    #[test]
    fn recluster_groups_by_similarity_and_seeds_from_the_best_face() {
        let mut store = FaceStore { version: 1, ..FaceStore::default() };
        let face = |asset: &str, score: f32, vector: [f32; 4]| FaceRecord {
            asset_id: asset.to_string(),
            box_: [0.0, 0.0, 0.1, 0.1],
            score,
            landmarks: [[0.0; 2]; 5],
            embedding: {
                let mut full = vec![0f32; EMBED_DIM];
                full[..4].copy_from_slice(&vector);
                normalize(&mut full);
                quantize(&full)
            },
        };
        // A 群（sim 阈值内互相靠近）
        store.push_faces(vec![
            face("a1", 0.95, [1.0, 0.0, 0.0, 0.0]),
            face("a2", 0.80, [0.98, 0.19, 0.0, 0.0]),
            face("a3", 0.70, [0.95, 0.30, 0.0, 0.0]),
            // B 群（与 A 正交）
            face("b1", 0.90, [0.0, 0.0, 1.0, 0.0]),
            face("b2", 0.60, [0.0, 0.0, 0.98, 0.19]),
        ]);
        store.recluster(Vec::new());

        assert_eq!(store.clusters.len(), 2, "两个正交群应各自成簇");
        let counts: Vec<usize> = store.clusters.iter().map(|c| c.faces.len()).collect();
        assert!(counts.contains(&3) && counts.contains(&2), "{counts:?}");
        // 簇心由分数最高者定调：a1 在的簇 id 应早于 b1。
        let first = &store.faces[store.clusters[0].faces[0]];
        assert_eq!(first.asset_id, "a1");
    }

    /// 姓名继承：重跑（相同嵌入）之后，名字必须跟人走。
    #[test]
    fn names_carry_across_reclustering() {
        let mut store = FaceStore { version: 1, ..FaceStore::default() };
        let face = |asset: &str, score: f32, vector: [f32; 4]| FaceRecord {
            asset_id: asset.to_string(),
            box_: [0.0, 0.0, 0.1, 0.1],
            score,
            landmarks: [[0.0; 2]; 5],
            embedding: {
                let mut full = vec![0f32; EMBED_DIM];
                full[..4].copy_from_slice(&vector);
                normalize(&mut full);
                quantize(&full)
            },
        };
        store.push_faces(vec![
            face("a1", 0.95, [1.0, 0.0, 0.0, 0.0]),
            face("a2", 0.80, [0.98, 0.19, 0.0, 0.0]),
        ]);
        store.recluster(Vec::new());
        store.names.insert(store.clusters[0].id.clone(), "妈妈".to_string());

        // 模拟重跑：同样的脸再来一遍。
        let old_centroids = store.centroids();
        let cloned = store.faces.clone();
        store.faces = cloned;
        store.recluster(old_centroids);

        assert_eq!(store.clusters.len(), 1);
        assert_eq!(
            store.names.get(&store.clusters[0].id).map(String::as_str),
            Some("妈妈"),
            "重跑之后名字丢了"
        );
    }

    /// 裁剪：不在图库里的脸要被丢掉，重聚类后簇也要跟着缩。
    #[test]
    fn retain_assets_drops_faces_of_vanished_photos() {
        let mut store = FaceStore { version: 1, ..FaceStore::default() };
        // 同一张非零嵌入：两脸同簇，第三张属于已消失的照片。
        let embedding = {
            let mut full = vec![0f32; EMBED_DIM];
            full[0] = 1.0;
            normalize(&mut full);
            quantize(&full)
        };
        let face = |asset: &str| FaceRecord {
            asset_id: asset.to_string(),
            box_: [0.0, 0.0, 0.1, 0.1],
            score: 0.9,
            landmarks: [[0.0; 2]; 5],
            embedding: embedding.clone(),
        };
        store.push_faces(vec![face("keep"), face("keep"), face("gone")]);
        assert!(store.retain_assets(&["keep".to_string()].into_iter().collect()));
        store.recluster(Vec::new());
        assert_eq!(store.faces.len(), 2);
        assert_eq!(store.clusters.len(), 1);
        assert_eq!(store.clusters[0].faces.len(), 2);
    }

    /// 人物列表的封面要落在**最大**的那张脸上。
    #[test]
    fn people_prefers_the_largest_face_as_cover() {
        let embedding = {
            let mut full = vec![0f32; EMBED_DIM];
            full[0] = 1.0;
            normalize(&mut full);
            quantize(&full)
        };
        let mut store = FaceStore { version: 1, ..FaceStore::default() };
        store.push_faces(vec![
            FaceRecord {
                asset_id: "small".to_string(),
                box_: [0.0, 0.0, 0.05, 0.05],
                score: 0.99,
                landmarks: [[0.0; 2]; 5],
                embedding: embedding.clone(),
            },
            FaceRecord {
                asset_id: "large".to_string(),
                box_: [0.0, 0.0, 0.4, 0.4],
                score: 0.62,
                landmarks: [[0.0; 2]; 5],
                embedding: embedding,
            },
        ]);
        store.recluster(Vec::new());
        let people = store.people(None);
        assert_eq!(people.len(), 1);
        assert_eq!(people[0].cover_asset_id.as_deref(), Some("large"));
        // 封面框要跟着一起回来：界面靠它把头像对准人脸，
        // 缺了它头像就是一张缩得看不清脸的整图。
        assert_eq!(people[0].cover_box, Some([0.0, 0.0, 0.4, 0.4]));
        assert_eq!(people[0].face_count, 2);
        assert_eq!(people[0].asset_count, 2);
    }

    /// 封面的照片已经不在图库里时要顺延到还在的那张，`cover_asset_id` 与
    /// `cover_box` 必须同时切过去——一个指向 A、框指向 B 的头像会裁到天上。
    #[test]
    fn people_skips_missing_cover_assets_when_a_filter_is_given() {
        let embedding = {
            let mut full = vec![0f32; EMBED_DIM];
            full[0] = 1.0;
            normalize(&mut full);
            quantize(&full)
        };
        let mut store = FaceStore { version: 1, ..FaceStore::default() };
        store.push_faces(vec![
            FaceRecord {
                asset_id: "deleted".to_string(),
                box_: [0.1, 0.1, 0.5, 0.5],
                score: 0.95,
                landmarks: [[0.0; 2]; 5],
                embedding: embedding.clone(),
            },
            FaceRecord {
                asset_id: "alive".to_string(),
                box_: [0.2, 0.2, 0.1, 0.1],
                score: 0.7,
                landmarks: [[0.0; 2]; 5],
                embedding: embedding,
            },
        ]);
        store.recluster(Vec::new());

        // 不过滤时选最大的脸（已删的那张）。
        let unfiltered = store.people(None);
        assert_eq!(unfiltered[0].cover_asset_id.as_deref(), Some("deleted"));

        // 过滤之后必须顺延到还在的那张，框同步换过去。
        let exists: HashSet<String> = ["alive".to_string()].into_iter().collect();
        let filtered = store.people(Some(&exists));
        assert_eq!(filtered[0].cover_asset_id.as_deref(), Some("alive"));
        assert_eq!(filtered[0].cover_box, Some([0.2, 0.2, 0.1, 0.1]));
        assert_eq!(filtered[0].asset_count, 1, "只剩一张照片还在");
        assert_eq!(filtered[0].face_count, 2, "人脸总数不受图库裁剪影响");
    }

    /// faces_of：一张照片里的人脸要带上归属人的名字。
    #[test]
    fn faces_of_reports_person_and_name() {
        let mut store = FaceStore { version: 1, ..FaceStore::default() };
        store.push_faces(vec![
            FaceRecord {
                asset_id: "p1".to_string(),
                box_: [0.1, 0.1, 0.2, 0.2],
                score: 0.9,
                landmarks: [[0.0; 2]; 5],
                embedding: vec![0i8; EMBED_DIM],
            },
            FaceRecord {
                asset_id: "p2".to_string(),
                box_: [0.5, 0.5, 0.2, 0.2],
                score: 0.8,
                landmarks: [[0.0; 2]; 5],
                embedding: vec![1i8; EMBED_DIM].into_iter().map(|v| v * 100).collect(),
            },
        ]);
        store.recluster(Vec::new());
        store.names.insert(store.clusters[0].id.clone(), "爸爸".to_string());
        let faces = store.faces_of("p1");
        assert_eq!(faces.len(), 1);
        assert_eq!(faces[0].name.as_deref(), Some("爸爸"));
        assert_eq!(faces[0].box_, [0.1, 0.1, 0.2, 0.2]);
    }
}
