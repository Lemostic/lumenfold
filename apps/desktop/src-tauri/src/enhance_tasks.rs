//! Independent asynchronous photo-enhancement jobs and history.
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock, atomic::{AtomicU64, Ordering}};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};
use crate::enhance::Progress;
use crate::error::LumenError;
use crate::library::SharedLibrary;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnhancementTask {
    pub id: String,
    pub asset_id: String,
    pub file_name: String,
    pub source_path: String,
    pub output_path: Option<String>,
    pub started_at: u64,
    pub finished_at: Option<u64>,
    pub duration_ms: Option<u64>,
    pub status: String,
    pub input_bytes: u64,
    pub output_bytes: Option<u64>,
    pub error: Option<String>,
    pub preview_path: Option<String>,
    /// 这一轮已经跑完的瓦片数。运行中由 `list` 从执行线程实时回填，结束后写入最终值。
    ///
    /// `#[serde(default)]` 是给老版本落盘的记录留的：那份 JSON 里没有这两个字段，
    /// 读回来是 0，界面按「进度未知」处理，不会因为缺字段丢掉整条历史。
    #[serde(default)]
    pub done_tiles: u32,
    /// 总瓦片数；0 表示模型还在加载，连总瓦片数都还没算出来。
    #[serde(default)]
    pub total_tiles: u32,
}

static TASKS: OnceLock<Mutex<Vec<EnhancementTask>>> = OnceLock::new();
static NEXT_ID: AtomicU64 = AtomicU64::new(1);
fn tasks() -> &'static Mutex<Vec<EnhancementTask>> { TASKS.get_or_init(|| Mutex::new(Vec::new())) }

/// 正在跑的任务的实时进度，按任务 id 各持一份。
///
/// 瓦片计数发生在执行线程里，每块瓦片几百毫秒一次。它不写任务记录——那是给
/// **历史**用的，每秒被前端轮询的实时值走这份映射，`list` 负责把两者对上。
/// 任务一结束就从这里摘掉，记录行里已经写入了最终值。
static LIVE_PROGRESS: OnceLock<Mutex<HashMap<String, Arc<Progress>>>> = OnceLock::new();
fn live_progress() -> &'static Mutex<HashMap<String, Arc<Progress>>> {
    LIVE_PROGRESS.get_or_init(|| Mutex::new(HashMap::new()))
}
fn now() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64 }

fn persist<R: tauri::Runtime>(app: &AppHandle<R>) {
    let Ok(dir) = app.path().app_data_dir() else { return };
    let _ = std::fs::create_dir_all(&dir);
    let tmp = dir.join("enhancement-tasks.json.tmp");
    let path = dir.join("enhancement-tasks.json");
    if let Ok(bytes) = serde_json::to_vec_pretty(&*tasks().lock().unwrap_or_else(|p| p.into_inner())) {
        let _ = std::fs::write(&tmp, bytes);
        let _ = std::fs::rename(tmp, path);
    }
}

pub fn restore<R: tauri::Runtime>(app: &AppHandle<R>) {
    let Ok(path) = app.path().app_data_dir().map(|d| d.join("enhancement-tasks.json")) else { return };
    let Ok(bytes) = std::fs::read(path) else { return };
    let Ok(mut rows) = serde_json::from_slice::<Vec<EnhancementTask>>(&bytes) else { return };
    for row in &mut rows { if row.status == "running" || row.status == "queued" { row.status = "interrupted".into(); row.finished_at = Some(now()); } }
    *tasks().lock().unwrap_or_else(|p| p.into_inner()) = rows;
}

pub fn list() -> Vec<EnhancementTask> {
    let mut rows = tasks().lock().unwrap_or_else(|p| p.into_inner()).clone();
    // 运行中的行把执行线程手里的实时瓦片计数合并进来。记录行本身不动——
    // 那是落盘的历史，只有任务终局才写。
    if let Ok(live) = live_progress().lock() {
        for row in &mut rows {
            if row.status == "running" {
                if let Some(progress) = live.get(&row.id) {
                    row.done_tiles = progress.done();
                    row.total_tiles = progress.total();
                }
            }
        }
    }
    rows
}

pub fn start<R: tauri::Runtime>(app: AppHandle<R>, state: State<'_, SharedLibrary>, asset_id: String) -> Result<EnhancementTask, LumenError> {
    let (source, file_name) = { let guard = state.lock().map_err(|_| LumenError::io("图库状态已损坏"))?; let pos = *guard.index.get(&asset_id).ok_or_else(|| LumenError::io("找不到这张照片"))?; (guard.assets[pos].path.clone(), guard.assets[pos].file_name.clone()) };
    let input_bytes = std::fs::metadata(&source).map_err(LumenError::from)?.len();
    let model = crate::models::weight_file(&app, crate::enhance::MODEL_ID)?;
    if !model.exists() { return Err(LumenError::not_indexed("增强模型尚未下载，请先在设置中下载")); }
    let id = format!("enh-{}-{}", now(), NEXT_ID.fetch_add(1, Ordering::Relaxed));
    let row = EnhancementTask { id: id.clone(), asset_id, file_name, source_path: source.to_string_lossy().into_owned(), output_path: None, started_at: now(), finished_at: None, duration_ms: None, status: "running".into(), input_bytes, output_bytes: None, error: None, preview_path: None, done_tiles: 0, total_tiles: 0 };
    tasks().lock().unwrap_or_else(|p| p.into_inner()).push(row.clone()); persist(&app);
    // 这份进度归这个任务私有：瓦片计数跟着执行线程走，界面的进度条读 `list`
    // 时由 `list` 从这里回填。结束后摘掉，避免映射无限增长。
    let progress = Arc::new(Progress::new());
    live_progress().lock().unwrap_or_else(|p| p.into_inner()).insert(id.clone(), Arc::clone(&progress));
    tauri::async_runtime::spawn_blocking(move || {
        // 排队期间被取消的任务在这里直接出局。enhance() 开头的 begin 会清掉取消
        // 标记——那是给复用全局槽位的 edit_image 路径准备的——所以排队中的取消
        // 必须在进入推理之前兑现。推理中的取消由瓦片循环自己看标记。
        let result = if progress.is_cancelled() {
            Err(LumenError::io("画质增强已取消"))
        } else {
            (|| -> Result<(String, u64), LumenError> {
                let image = image::ImageReader::open(&source).map_err(LumenError::from)?.with_guessed_format().map_err(|e| LumenError::unsupported(e.to_string()))?.decode().map_err(|e| LumenError::unsupported(e.to_string()))?;
                let rgb = image.to_rgb8();
                let enhanced = crate::enhance::enhance(&rgb, &model, &progress)?;
                let output = source.with_file_name(format!("{}.enhanced.jpg", source.file_stem().and_then(|x| x.to_str()).unwrap_or("photo")));
                let preview_dir = app.path().app_cache_dir().map_err(|e| LumenError::io(e.to_string()))?.join("enhancement-previews");
                std::fs::create_dir_all(&preview_dir).map_err(LumenError::from)?;
                let preview = preview_dir.join(format!("{id}.jpg"));
                enhanced.save(&output).map_err(|e| LumenError::io(e.to_string()))?;
                enhanced.save(&preview).map_err(|e| LumenError::io(e.to_string()))?;
                let size = std::fs::metadata(&output).map_err(LumenError::from)?.len();
                Ok((format!("{}|{}", output.display(), preview.display()), size))
            })()
        };
        let ended = now();
        // 终局时把进度定格写进记录：成功是满格，失败/取消是停下来的那一刻。
        // 之后 `list` 不再回填这条（状态已经不是 running），它就是最终值。
        let (final_done, final_total) = (progress.done(), progress.total());
        let mut rows = tasks().lock().unwrap_or_else(|p| p.into_inner());
        if let Some(row) = rows.iter_mut().find(|r| r.id == id) {
            row.done_tiles = final_done; row.total_tiles = final_total; row.finished_at = Some(ended); row.duration_ms = Some(ended.saturating_sub(row.started_at));
            match result {
                Ok((paths, size)) => { let mut it = paths.split('|'); row.output_path = it.next().map(str::to_owned); row.preview_path = it.next().map(str::to_owned); row.output_bytes = Some(size); row.status = "succeeded".into(); },
                // 取消不是失败：标记位在，就是用户自己叫停的，不给它挂错误详情。
                Err(err) => if progress.is_cancelled() { row.status = "cancelled".into(); } else { row.status = "failed".into(); row.error = Some(err.to_string()); },
            }
        }
        drop(rows);
        live_progress().lock().unwrap_or_else(|p| p.into_inner()).remove(&id);
        persist(&app);
    });
    Ok(row)
}

/// 请一个增强任务停下来。正在跑的那块瓦片会跑完，任务随后以「已取消」收尾。
///
/// id 不存在或是任务刚好已经结束，都是安静地不动——界面按秒轮询，用户按下取消
/// 到命令落地之间任务可能自己跑完了，那不是错误，也不值得一条报错横幅。
pub fn cancel(id: &str) {
    if let Ok(live) = live_progress().lock() {
        if let Some(progress) = live.get(id) {
            progress.request_cancel();
        }
    }
}

#[tauri::command]
pub async fn start_enhancement<R: tauri::Runtime>(app: AppHandle<R>, state: State<'_, SharedLibrary>, asset_id: String) -> Result<EnhancementTask, LumenError> { start(app, state, asset_id) }
#[tauri::command]
pub async fn enhancement_tasks() -> Vec<EnhancementTask> { list() }
/// 取消一个正在跑的增强任务。任务已经结束就安静地不动——那不是错误。
#[tauri::command]
pub async fn cancel_enhancement_task(id: String) { cancel(&id) }
