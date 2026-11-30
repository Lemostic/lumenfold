//! Filesystem scanning and header probing for Lumenfold.
//!
//! # Scope, and why it is this way
//!
//! Everything in this crate is the **no-native-dependency fallback path**:
//!
//! * [`probe`] reads image headers with the pure-Rust `image` crate and pulls
//!   `DateTimeOriginal` / `DateTimeDigitized` out of EXIF with `kamadak-exif`.
//!   It is cheap (headers only) and needs no native library. What `image` has no
//!   decoder for is handed to the OS: HEIC dimensions come from WIC
//!   (`lumenfold-wic`, Windows only) and HEIC capture dates from `kamadak-exif`,
//!   which understands the ISOBMFF `ftyp` box that HEIF files carry. RAW
//!   (CR2/NEF/DNG) still probes as `0x0` with no capture date.
//! * Thumbnailing (see the app crate) is likewise full-decode-then-resize in
//!   pure Rust, with the same WIC hand-off for HEIC.
//!
//! ADR-0001 picked **libvips** (`rust-vips`, plus `libheif` and `libraw`) as
//! the decode and scale pipeline because `shrink-on-load` beats full decode by
//! about an order of magnitude on thumbnail throughput. That pipeline replaces
//! **both** of the fallbacks above in M1: libvips/libheif/libraw give RAW/HEIC
//! dimensions and dates from headers, and the same library generates the
//! thumbnails. Nothing here is intended to survive that swap unchanged; the
//! `AssetRecord` shape and the `id` derivation are what the rest of the app
//! depends on, and those stay.
//!
//! The WIC hand-off is deliberately the *same shape* as the future libvips one:
//! one call for dimensions, one for a decode. Swapping the implementation in M1
//! does not touch any caller.

use std::collections::{HashMap, HashSet};
use std::io;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

/// Extensions treated as photos by the walker.
///
/// RAW variants are included on purpose: [`scan`] records them with whatever
/// [`probe`] managed to read, which today is often nothing.
const PHOTO_EXTENSIONS: &[&str] = &[
    "jpg", "jpeg", "png", "webp", "tif", "tiff", "heic", "heif", "gif", "cr2", "nef", "dng",
];

/// 装着「一段能播的视频」的扩展名。
///
/// 实况照片在磁盘上不是一个文件，而是一对：静态图和一段几秒的视频共用同一个文件名主干。
/// iCloud Photos 在 Windows 上就摆成 `IMG_1234.HEIC` + `IMG_1234.MOV`，见
/// [`motion_video_for`]。
const MOTION_EXTENSIONS: &[&str] = &["mov", "mp4", "m4v"];

/// Directory names that never contain user photos and are expensive to walk.
const SKIP_DIRS: &[&str] = &["@eaDir", ".thumbnails", "node_modules", ".git"];

/// What [`probe`] managed to read out of one file.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct AssetProbe {
    /// Pixel width, `0` when the format could not be probed.
    pub width: u32,
    /// Pixel height, `0` when the format could not be probed.
    pub height: u32,
    /// Capture time in Unix seconds, `None` when the file carries no EXIF date.
    pub taken_at: Option<i64>,
    /// 类别标记位，见 [`classify`]。
    ///
    /// 真实的 [`probe`] 结果**总是**带 [`TAG_CLASSIFIED`]；只有 `Default` 出来的
    /// 空探测是 0，那正表示「什么都没读到、因此也谈不上分类」。
    pub tags: u32,
}

/// One file discovered by [`scan`], with everything the indexer read.
///
/// Derives serde so the record can be written to the persisted index snapshot
/// and read back without the app crate hand-rolling a parallel DTO that would
/// drift from this struct on the first field someone adds.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct AssetRecord {
    /// Stable id: first 16 hex chars of BLAKE3 over the lowercased absolute path.
    pub id: String,
    /// Absolute path on disk.
    pub path: PathBuf,
    /// File name including extension.
    pub file_name: String,
    /// Size in bytes.
    pub bytes: u64,
    /// Last modified time as Unix seconds; `0` if the platform cannot report it.
    pub mtime_secs: i64,
    /// Pixel width, `0` when unknown.
    pub width: u32,
    /// Pixel height, `0` when unknown.
    pub height: u32,
    /// Capture time in Unix seconds, `None` when unknown.
    pub taken_at: Option<i64>,
    /// 类别标记位，见 [`classify`]。
    ///
    /// `#[serde(default)]` 是为了让**旧快照**仍能读进来：那些记录的 tags 是 0，
    /// 也就是「还没分过类」。增量扫描看到这一位没设会重新读一次容器头，
    /// 所以这次升级不需要清库重建，分类会在后台一轮一轮补齐。
    #[serde(default)]
    pub tags: u32,
    /// 算这份 `tags` 时用的 [`CLASSIFIER_VERSION`]。
    ///
    /// 复用记录时要求它对得上。老快照里没有这个字段（读成 0），于是升级后的第一次
    /// 扫描会把全库重分一遍类——这是「改了分类规则却看不见变化」唯一的解法。
    #[serde(default)]
    pub classifier: u16,
}

/// Whether a lowercased (or uppercased) file extension is a photo.
pub fn is_photo_extension(ext: &str) -> bool {
    let ext = ext.trim_start_matches('.').to_ascii_lowercase();
    PHOTO_EXTENSIONS.contains(&ext.as_str())
}

/// Derives the asset id from an absolute path.
///
/// The id is a hash of the *lowercased* path, so the same file yields the same
/// id on Windows and on a case-sensitive filesystem.
pub fn asset_id_for(path: &Path) -> String {
    let mut key = path.to_string_lossy().to_lowercase().into_bytes();
    // Hash over the raw bytes plus their length: without the length prefix a
    // path list is still unambiguous here because we only ever hash one path,
    // but the length keeps the input description honest.
    key.extend_from_slice(&(path.as_os_str().len() as u64).to_le_bytes());
    blake3::hash(&key).to_hex()[..16].to_string()
}

/// Aspect-ratio bucket for a thumbnail tile.
pub fn orientation(width: u32, height: u32) -> &'static str {
    match (width, height) {
        (0, 0) => "unknown",
        (w, h) if w == h => "square",
        (w, h) if w > h => "landscape",
        _ => "portrait",
    }
}

/* ------------------------------------------------------------------ 分类标记 */

/// 动图：**多帧 GIF**。
///
/// # 为什么只剩 GIF
///
/// 这一位以前覆盖 GIF / APNG / 动画 WebP / HEIF 图像序列四样东西。产品上「动图」
/// 是特指 GIF 的——用户在文件管理器里双击 GIF 期待它动，点开一张 APNG 并没有那个预期。
/// 混在一格里的后果是这一格的含义说不清：筛出来的到底是哪种格式？
///
/// APNG、动画 WebP 和 HEIF 图像序列于是不再落进任何类别。这是有意的取舍，不是漏掉：
/// 它们在照片库里极其罕见，而「动图」这个格子必须名副其实。
pub const TAG_ANIMATED: u32 = 1 << 0;
/// 截图：文件名像截图，或者是「没有拍摄时间 + PNG + 尺寸正好是某个常见屏幕分辨率」。
pub const TAG_SCREENSHOT: u32 = 1 << 1;
/// 相机 RAW（本版本扫描的 RAW 只有 cr2/nef/dng，见 `PHOTO_EXTENSIONS`）。
pub const TAG_RAW: u32 = 1 << 2;
/// 全景：长边至少是短边的 2.5 倍。
pub const TAG_PANORAMA: u32 = 1 << 3;
/// 实况：苹果的 Live Photo —— 一张静态图加一段同名的短视频。
///
/// # 判定依据是「旁边有没有那段视频」，不是「这是不是 HEIF」
///
/// HEIF 只是一个容器格式，HEIC 静态照片、HEIF 图像序列（`msf1` 品牌）都装在里面，
/// 它们都不是实况。实况的判据是**成对存在**：同一个目录下、同一个文件名主干的
/// `.MOV` / `.mp4` / `.m4v`。这条判据能同时回答两个问题——「它是不是实况」和
/// 「那段视频在哪」，后者正是大图预览要拿来播的东西。
///
/// # 为什么不是「HEIF 就算实况」
///
/// HEIF 图像序列（`ftyp` 里有 `msf1` 品牌）也是 HEIF，但它是连拍堆栈而不是实况。
/// 从用户图库里抽样的 300 个 HEIC，`ftyp` 全部是 `heic` + `mif1`：一个实况都没有。
/// 也就是说「按 HEIF 认实况」在真实图库上召回率为零，而「按同名视频认」一次就找齐了
/// 本机 iCloud Photos 里的 1317 对。
///
/// 详见 [`motion_video_for`]。
pub const TAG_LIVE_PHOTO: u32 = 1 << 4;

/// 「这条记录已经分过类」的标记位。
///
/// # 为什么要有这一位
///
/// 老快照里没有 `tags` 字段，`#[serde(default)]` 读回来是 0。而 0 在任何一条
/// 分类规则下都不是合法结果（自己的位总是会被设上），所以「没有这一位」可以
/// 干净地表示「这条记录还没分类过」。增量扫描据此重新读一次它的容器头，
/// 于是这次升级不需要清库重建：分类会在后台一轮一轮补齐。
///
/// 用一个高位是为了让它和将来新增的类别位互不打扰。
pub const TAG_CLASSIFIED: u32 = 1 << 31;

/// 用户可以在界面上按这些类别筛选（不含 `TAG_CLASSIFIED`）。
pub const FILTERABLE_TAGS: &[(&str, u32)] = &[
    ("live-photo", TAG_LIVE_PHOTO),
    ("animated", TAG_ANIMATED),
    ("screenshot", TAG_SCREENSHOT),
    ("raw", TAG_RAW),
    ("panorama", TAG_PANORAMA),
];

/// 分类规则的版本号。
///
/// # 为什么需要它
///
/// 增量扫描会跳过「大小和修改时间都没变、而且已经分过类」的记录。加一个新类别位
/// 不影响这条规则——老记录本来就没有这一位，扫到时会被重新读一次。**但改变已有类别位
/// 的含义会**：老记录带着上一版规则算出来的标签，而它们看上去「已经分过类」，于是
/// 再扫一万次也不会被纠正。
///
/// 每一版分类规则都把版本号写进记录，复用记录时要求版本号对得上。老快照里没有这个
/// 字段（`#[serde(default)]` 读成 0），于是升级后的第一次扫描会把全库重分一遍类。
pub const CLASSIFIER_VERSION: u16 = 2;

/// 把界面传来的类别 id 翻成标记位。未知 id 返回 `None`，由调用方如实报错。
pub fn tag_bit(name: &str) -> Option<u32> {
    FILTERABLE_TAGS
        .iter()
        .find(|(id, _)| *id == name)
        .map(|(_, bit)| *bit)
}

/// RAW 扩展名。只列扫描器真的会登记的那几个，避免界面说「能筛 RAW」而其实没有。
fn is_raw_extension(ext: &str) -> bool {
    matches!(ext, "cr2" | "nef" | "dng")
}

/// 长边至少是短边的 2.5 倍算全景。
///
/// 用整数比较而不是浮点：`宽 * 2 >= 高 * 5` 就是 `宽 / 高 >= 2.5`，
/// 不会因为浮点误差把一张刚好 2.5 的照片判进或判出。
fn is_panorama(width: u32, height: u32) -> bool {
    if width == 0 || height == 0 {
        return false;
    }
    let (long, short) = if width >= height { (width, height) } else { (height, width) };
    u64::from(long) * 2 >= u64::from(short) * 5
}

/// 常见屏幕分辨率，用来认那些文件名完全没有线索的截图。
///
/// 这一条单独用会误判（16:9 的照片也是 1920x1080），所以它必须和
/// 「PNG + 没有拍摄时间」一起用，见 [`looks_like_screenshot`]。
const SCREEN_SIZES: &[(u32, u32)] = &[
    (1920, 1080),
    (2560, 1440),
    (3840, 2160),
    (1366, 768),
    (1600, 900),
    (1680, 1050),
    (1280, 720),
    (1440, 900),
    (2880, 1800),
    (2560, 1600),
    (1920, 1200),
    (3440, 1440),
    (1024, 768),
    (1280, 1024),
    (1170, 2532),
    (1179, 2556),
    (1284, 2778),
    (1290, 2796),
    (1320, 2868),
    (1080, 1920),
    (1080, 2160),
    (1080, 2340),
    (1080, 2400),
    (1440, 2560),
    (1440, 3040),
    (720, 1280),
    (750, 1334),
    (1125, 2436),
    (828, 1792),
    (1242, 2688),
    (1536, 2048),
    (1668, 2388),
    (2048, 2732),
];

/// 文件名里出现这些片段就当成截图。中英文都列，因为这两边的命名习惯都在用。
const SCREENSHOT_MARKERS: &[&str] = &[
    "screenshot",
    "screen shot",
    "screen_shot",
    "screen-shot",
    "screencap",
    "screen capture",
    "snipaste",
    "截图",
    "截屏",
    "屏幕快照",
    "屏幕截图",
];

/// 截图判定：两条信号，任一条命中就算。
///
/// 1. **文件名**里有明确的截图标记。这一条精度高、召回一般。
/// 2. **PNG + 没有拍摄时间 + 尺寸正好等于某个常见屏幕分辨率**。这一条是为了
///    兜住手机截图——iPhone 的截图叫 `IMG_xxxx.PNG`，光看名字和相机照片没区别。
///
/// 两条都是启发式，会漏也会误。界面上必须把这条规则说清楚，不能让用户以为
/// 这是文件里写着的事实。
fn looks_like_screenshot(
    file_name: &str,
    ext: &str,
    width: u32,
    height: u32,
    taken_at: Option<i64>,
) -> bool {
    let name = file_name.to_lowercase();
    if SCREENSHOT_MARKERS.iter().any(|marker| name.contains(marker)) {
        return true;
    }
    if ext != "png" || taken_at.is_some() || width < 600 || height < 600 {
        return false;
    }
    SCREEN_SIZES
        .iter()
        .any(|(w, h)| (*w == width && *h == height) || (*w == height && *h == width))
}

/// 读文件开头的一小段。分类只需要容器头，不必把整张图读进来。
fn read_prefix(path: &Path, limit: u64) -> Option<Vec<u8>> {
    use std::io::Read;
    let file = std::fs::File::open(path).ok()?;
    let mut buffer = Vec::new();
    file.take(limit).read_to_end(&mut buffer).ok()?;
    Some(buffer)
}

/// 跳过一个以 0 字节结尾的 GIF 子块序列，返回下一个块的偏移。
fn skip_gif_sub_blocks(data: &[u8], mut offset: usize) -> usize {
    while offset < data.len() {
        let length = data[offset] as usize;
        offset += 1;
        if length == 0 {
            break;
        }
        offset += length;
    }
    offset
}

/// GIF 是不是动图：走一遍块结构，数到第二个图像描述符就收工。
///
/// 不能在字节流里直接搜 `0x2C`——那个值会出现在像素数据里。
/// 必须按块长度跳过去，所以这里做一遍最小解析。
fn gif_is_animated(data: &[u8]) -> bool {
    if data.len() < 13 || &data[0..3] != b"GIF" {
        return false;
    }
    // 逻辑屏幕描述符占 6..13，其中第 10 字节的 bit7 表示有没有全局颜色表。
    let packed = data[10];
    let mut offset = 13;
    if packed & 0x80 != 0 {
        offset += 3 * (1usize << ((packed & 0x07) + 1));
    }

    let mut images = 0usize;
    while offset < data.len() {
        match data[offset] {
            // trailer：到此为止，没有第二帧。
            0x3B => return false,
            0x2C => {
                images += 1;
                if images > 1 {
                    return true;
                }
                if offset + 10 > data.len() {
                    return false;
                }
                let local = data[offset + 9];
                offset += 10;
                if local & 0x80 != 0 {
                    offset += 3 * (1usize << ((local & 0x07) + 1));
                }
                // LZW 最小码长占 1 字节，后面是图像数据的子块。
                offset = skip_gif_sub_blocks(data, offset + 1);
            }
            // 扩展块：0x21 + 标签，后面是子块。
            0x21 => {
                if offset + 2 > data.len() {
                    return false;
                }
                offset = skip_gif_sub_blocks(data, offset + 2);
            }
            _ => return false,
        }
    }
    false
}

/// 一张照片旁边那段实况视频在哪。
///
/// # 实况在磁盘上的样子
///
/// 苹果的实况照片不是一个文件，是**一对**：静态图和一段 1.5–3 秒的视频共用同一个
/// 文件名主干。iCloud Photos 在 Windows 上原样落盘：
///
/// ```text
/// IMG_0001.HEIC   ← 静态图，进图库
/// IMG_0001.MOV    ← 那 3 秒，进不进图库都不影响，它是我们要找的「另一半」
/// ```
///
/// 所以判据不是「这是不是 HEIF」——HEIF 是个容器格式，静态 HEIC 和 HEIF 图像序列
/// （`msf1` 品牌）都装在里面，两者都不是实况。判据是**同名视频在旁边**。
///
/// # 为什么要遍历扩展名的大小写
///
/// iCloud 落的是大写 `.MOV`，各家导出工具落的是小写 `.mp4`。在 Windows 和默认配置的
/// macOS 上文件系统本身不分大小写，`同名.mov` 直接就能打开；在分大小写的 Linux 上
/// 就必须把两种写法都试一遍。只试一种等于让实况识别依赖运行平台。
///
/// 只对静态图格式调用它：每张照片都探一次同目录在 iCloud 这种云端占位符目录上并不便宜，
/// 而 RAW、PNG、TIFF 永远不会是实况的静态那一半。
pub fn motion_video_for(path: &Path) -> Option<PathBuf> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    if !matches!(ext.as_str(), "heic" | "heif" | "jpg" | "jpeg") {
        return None;
    }
    let stem = path.file_stem()?;
    let dir = path.parent()?;
    for motion_ext in MOTION_EXTENSIONS {
        for candidate_ext in [motion_ext.to_ascii_lowercase(), motion_ext.to_ascii_uppercase()] {
            let candidate = dir.join(stem).with_extension(candidate_ext);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// 目录里所有运动视频的文件名主干（小写）。
///
/// 扫描器用它替代 [`motion_video_for`]：一次 `read_dir` 换整目录的答案，
/// 而不是每张照片付 6 次 `stat`。在 iCloud 这种「打开目录就要问云端」的盘上，
/// 这个差别是秒级和分钟级的差别。
pub fn motion_stems_in(dir: &Path) -> HashSet<String> {
    let mut stems = HashSet::new();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return stems;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(ext) = path.extension().and_then(|value| value.to_str()) else {
            continue;
        };
        if !MOTION_EXTENSIONS
            .iter()
            .any(|known| known.eq_ignore_ascii_case(ext))
        {
            continue;
        }
        if let Some(stem) = path.file_stem().and_then(|value| value.to_str()) {
            stems.insert(stem.to_lowercase());
        }
    }
    stems
}

/// 给一张照片打上类别标记。返回的位里**总是**带上 [`TAG_CLASSIFIED`]。
///
/// 这是一个纯函数加几次文件头读取；读不到头只影响「动图」这一位，
/// 其余几位仍然如实给出，不会把整张照片判成未知。
pub fn classify(
    path: &Path,
    file_name: &str,
    ext: &str,
    width: u32,
    height: u32,
    taken_at: Option<i64>,
) -> u32 {
    classify_with_motion(
        path,
        file_name,
        ext,
        width,
        height,
        taken_at,
        motion_video_for(path).is_some(),
    )
}

/// [`classify`] 的扫描器版本：实况的判据由调用方给，不在这里探目录。
///
/// 分成两个入口是因为「有没有同名视频」这件事有两种拿法：单独判一张照片时探一下
/// 同目录就够（[`motion_video_for`]），而扫描整个目录时同一份答案应该只读一次
/// （[`motion_stems_in`]）。让扫描器走探目录那条路，等于在云端占位符目录上
/// 每张照片多付六次 `stat`。
pub fn classify_with_motion(
    path: &Path,
    file_name: &str,
    ext: &str,
    width: u32,
    height: u32,
    taken_at: Option<i64>,
    has_motion: bool,
) -> u32 {
    let mut tags = TAG_CLASSIFIED;

    if is_raw_extension(ext) {
        tags |= TAG_RAW;
    }
    if is_panorama(width, height) {
        tags |= TAG_PANORAMA;
    }
    if looks_like_screenshot(file_name, ext, width, height, taken_at) {
        tags |= TAG_SCREENSHOT;
    }
    if has_motion {
        tags |= TAG_LIVE_PHOTO;
    }

    // 「动图」是特指 GIF，所以只有 GIF 需要读容器头。其余格式连头都不用开。
    // 单帧 GIF 不算动图——那是一张普通的静态图，只是碰巧用了 GIF 容器。
    if ext == "gif" && read_prefix(path, 64 * 1024).is_some_and(|data| gif_is_animated(&data)) {
        tags |= TAG_ANIMATED;
    }

    tags
}

/// Reads dimensions and, for JPEG/TIFF/HEIF, the capture date, from `path`.
///
/// Never fails: a file that cannot be opened, is not an image, or uses a format
/// nothing here can decode (RAW) yields `AssetProbe::default()` — `0x0`, no date
/// — because one unreadable file must not abort a scan of a folder.
///
/// # HEIC：`image` 读不出来，但这不代表读不出来
///
/// `image` 0.25 没有 HEIF 解码器，所以 `into_dimensions()` 对 `.HEIC` 永远返回
/// `Err`——iPhone 照片在图库里就是一片 0x0 的格子。这里退回系统自带的 WIC 编解码层
/// （见 `lumenfold-wic`）：尺寸能如实读出来，且不需要引入任何要编译的原生依赖。
///
/// 顺序是刻意这样排的：先试纯 Rust 路径，它对 JPEG/PNG 只需要读头部、代价最低；
/// WIC 那条路要初始化 COM 并实例化解码器，是更贵的一步，只在必要时付。
///
/// 没有装 HEIF 扩展的机器上 `lumenfold_wic::dimensions` 返回 `None`，
/// 于是一张读不了的 HEIC 仍然落回 `0x0`——和以前一样，只是现在这个 `0x0`
/// 真的只表示「读不到」，不再表示「这个格式不支持」。
pub fn probe(path: &Path) -> AssetProbe {
    probe_with_motion(path, motion_video_for(path).is_some())
}

/// [`probe`] 的扫描器版本：实况的判据由调用方给。
///
/// 见 [`classify_with_motion`] 为什么要有这个入口。
pub fn probe_with_motion(path: &Path, has_motion: bool) -> AssetProbe {
    let dimensions = image::ImageReader::open(path)
        .ok()
        .and_then(|reader| {
            // `with_guessed_format` sniffs the magic bytes, so the extension
            // does not have to be right.
            reader.with_guessed_format().ok()
        })
        .and_then(|reader| reader.into_dimensions().ok())
        .map(|(width, height)| (width, height))
        .filter(|(width, height)| *width > 0 && *height > 0)
        // 纯 Rust 路径失败时才问系统。顺序反过来会让每一张 JPEG 都白付一次 COM 初始化。
        .or_else(|| lumenfold_wic::dimensions(path))
        .filter(|(width, height)| *width > 0 && *height > 0);

    let taken_at = exif_taken_at(path);

    let (width, height) = dimensions.unwrap_or((0, 0));
    let ext = path
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase())
        .unwrap_or_default();
    let file_name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or_default();
    let tags = classify_with_motion(path, file_name, &ext, width, height, taken_at, has_motion);

    AssetProbe {
        width,
        height,
        taken_at,
        tags,
    }
}

/// EXIF `DateTimeOriginal` (0x9003), falling back to `DateTimeDigitized` (0x9004).
///
/// # 为什么 HEIC 也在这里
///
/// 这个白名单以前是「只读 JPEG 和 TIFF 容器」。它现在不成立了：
/// `kamadak-exif` 0.6.1 有 `isobmff.rs`，里面有 `HEIF_BRANDS = [b"mif1", b"msf1"]`
/// 和 `is_heif()`，`read_from_container` 因此认得 HEIF 的 `ftyp` 盒子并去里面找
/// EXIF。抽样过的用户文件每一个的 major brand 都是 `heic`，兼容品牌里有 `mif1`，
/// 所以 `is_heif()` 全部命中。
///
/// 换句话说，HEIC 的拍摄日期从来都在文件里，缺的只是这行白名单。
/// 少了它，iPhone 照片即使尺寸读对了，也会因为没有日期而掉进「未知时间」分组。
fn exif_taken_at(path: &Path) -> Option<i64> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    if !matches!(
        ext.as_str(),
        "jpg" | "jpeg" | "tif" | "tiff" | "heic" | "heif"
    ) {
        return None;
    }

    let file = std::fs::File::open(path).ok()?;
    let mut reader = std::io::BufReader::new(file);
    // `read_from_container` locates the EXIF block for us, whatever the
    // container is: it handles the JPEG APP1 segment, a bare TIFF header, and
    // the ISOBMFF `meta`/`iinf` walk HEIF needs.
    let exif = exif::Reader::new().read_from_container(&mut reader).ok()?;

    for field in exif.fields() {
        let tag = field.tag.number();
        if tag != 0x9003 && tag != 0x9004 {
            continue;
        }
        if let exif::Value::Ascii(raw) = &field.value {
            // A malformed tag can hold several NUL-separated strings; the
            // first parseable one wins.
            if let Some(seconds) = raw.iter().find_map(|chunk| parse_exif_datetime(chunk)) {
                return Some(seconds);
            }
        }
    }
    None
}

/// Parses `"YYYY:MM:DD HH:MM:SS"` (as written by EXIF) into Unix seconds, UTC.
///
/// Returns `None` for anything that does not parse; the field is advisory.
fn parse_exif_datetime(raw: &[u8]) -> Option<i64> {
    // EXIF writes `"YYYY:MM:DD HH:MM:SS"`. The date and the time are separated
    // by whitespace, not by a colon, so splitting on `:` alone would glue
    // `"04 05"` together as the day. Split in two steps.
    let text = std::str::from_utf8(raw).ok()?.trim_end_matches('\0').trim();
    let mut fields = text.split_whitespace();
    let mut date = fields.next()?.split(':');
    let year: i64 = date.next()?.parse().ok()?;
    let month: u32 = date.next()?.parse().ok()?;
    let day: u32 = date.next()?.parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }

    // A date with no time component is written midnight UTC.
    let (hour, minute, second) = match fields.next() {
        None => (0, 0, 0),
        Some(hms) => {
            let mut hms = hms.split(':');
            let hour: i64 = hms.next()?.parse().ok()?;
            let minute: i64 = hms.next().unwrap_or("0").parse().ok()?;
            let second: i64 = hms.next().unwrap_or("0").parse().ok()?;
            (hour, minute, second)
        }
    };
    Some(days_from_civil(year, month, day) * 86_400 + hour * 3_600 + minute * 60 + second)
}

/// Days since 1970-01-01 for a proleptic Gregorian date (Howard Hinnant's algorithm).
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m = month as i64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + day as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Walks `root` and returns one [`AssetRecord`] per photo file, sorted by path.
///
/// `progress` is called with the running record count after each file is
/// probed. Symlinks are not followed, and dotfiles plus the directories in
/// `SKIP_DIRS` are skipped.
pub fn scan(root: &Path, progress: &mut impl FnMut(usize)) -> io::Result<Vec<AssetRecord>> {
    let mut records = Vec::new();
    scan_each(root, &mut |record| records.push(record), progress)?;
    records.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(records)
}

/// Like [`scan`], but hands each record to `on_record` as it is discovered.
///
/// This is what the app uses: it publishes records into shared state while the
/// walk is still running, so the UI can fill the grid before the scan ends.
/// Records arrive in walk order, not sorted; sort the collected set yourself if
/// order matters.
pub fn scan_each(
    root: &Path,
    on_record: &mut dyn FnMut(AssetRecord),
    progress: &mut dyn FnMut(usize),
) -> io::Result<()> {
    scan_each_while(root, on_record, progress, &|| false)
}

/// [`scan_each`] with a cooperative stop flag.
///
/// 取消走的是协作式：walker 每发现一个文件就问一次 should_stop，
/// 而不是让 UI 线程去 kill 扫描线程。一次 stop 的代价是再多读一个文件的头，
/// 对几万张的图库来说是毫秒级；换来的是 on_record 绝不会在取消之后再往状态里塞记录，
/// 那正是「点了取消，照片数量还在涨」的那种竞态。
pub fn scan_each_while(
    root: &Path,
    on_record: &mut dyn FnMut(AssetRecord),
    progress: &mut dyn FnMut(usize),
    should_stop: &dyn Fn() -> bool,
) -> io::Result<()> {
    if !root.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            format!("{} is not a directory", root.display()),
        ));
    }

    let mut count = 0usize;
    let walker = walkdir::WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| !is_skipped(entry.file_name()));

    // 同一个目录里的照片共用一份「这里有哪些实况视频」的答案。
    // WalkDir 是深度优先的，同一个目录的条目连续产出，所以只在目录变化时重读一次。
    let mut motion_dir: Option<PathBuf> = None;
    let mut motion_stems: HashSet<String> = HashSet::new();

    for entry in walker {
        // An unreadable directory or dangling symlink is skipped, not fatal.
        let Ok(entry) = entry else { continue };
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
            continue;
        };
        if !is_photo_extension(ext) {
            continue;
        }

        if should_stop() {
            return Ok(());
        }

        let dir = path.parent().unwrap_or(root).to_path_buf();
        if motion_dir.as_deref() != Some(dir.as_path()) {
            motion_stems = motion_stems_in(&dir);
            motion_dir = Some(dir);
        }
        let has_motion = path
            .file_stem()
            .and_then(|stem| stem.to_str())
            .is_some_and(|stem| motion_stems.contains(&stem.to_lowercase()));

        let Ok(metadata) = entry.metadata() else { continue };
        let probe = probe_with_motion(path, has_motion);
        let absolute = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        let file_name = entry.file_name().to_string_lossy().into_owned();

        on_record(AssetRecord {
            id: asset_id_for(&absolute),
            path: absolute,
            file_name,
            bytes: metadata.len(),
            mtime_secs: modified_secs(&metadata),
            width: probe.width,
            height: probe.height,
            taken_at: probe.taken_at,
            tags: probe.tags,
            classifier: CLASSIFIER_VERSION,
        });
        count += 1;
        progress(count);
    }
    Ok(())
}

/// What one incremental walk actually had to do.
///
/// 界面要拿它说人话：「复用 12,340 张 / 重新读取 12 张」和「复用 0 张 /
/// 重新读取 12,340 张」是两件完全不同的事，前者是秒开，后者是重扫全库。
/// 不把这个区别统计出来，增量扫描就只是一句没人能验证的口号。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ScanOutcome {
    /// Photo files the walk saw.
    pub visited: usize,
    /// Files whose size and mtime were unchanged, so the cached record was reused verbatim.
    pub reused: usize,
    /// Files that had to be opened and probed.
    pub probed: usize,
    /// The walk stopped early because `should_stop` flipped.
    pub cancelled: bool,
}

/// [`scan_each_while`] against a previously saved index, reusing what it can.
///
/// This is the difference between reopening a library and re-indexing it. The
/// expensive part of a scan is not the directory walk — that is a `stat` per
/// file — it is [`probe`], which opens the file, decodes the header and parses
/// EXIF, once per photo. So the walker still visits every file, but when
/// [`asset_id_for`] resolves to a cached record whose size and mtime are both
/// unchanged, it hands that record straight back and never opens the photo.
///
/// `on_record` receives `(record, from_cache)`. The `false` case is the only one
/// that needs new work in the caller: a reused record is by definition already
/// in the persisted index, so upserting it again would be a no-op at best.
/// Both cases are still delivered so the caller can track *which ids exist on
/// disk* — that set is what lets externally deleted photos fall out of the index
/// without a full rebuild.
///
/// A cache miss is not an error and a cache hit is not a guarantee: a file can
/// change without changing its size or mtime if something rewrites it in place
/// with a restored timestamp. That case degrades to showing the previous probe
/// of that file, which is the same answer a rescan would have given a moment
/// earlier — not a wrong answer, just a stale one.
pub fn scan_each_while_cached(
    root: &Path,
    cache: &HashMap<String, AssetRecord>,
    on_record: &mut dyn FnMut(AssetRecord, bool),
    progress: &mut dyn FnMut(usize),
    should_stop: &dyn Fn() -> bool,
) -> io::Result<ScanOutcome> {
    let mut outcome = ScanOutcome::default();
    if !root.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            format!("{} is not a directory", root.display()),
        ));
    }

    let walker = walkdir::WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| !is_skipped(entry.file_name()));

    // 见 [`scan`] 里同名的那段：实况视频按目录收集一次，不逐张照片去探。
    let mut motion_dir: Option<PathBuf> = None;
    let mut motion_stems: HashSet<String> = HashSet::new();

    for entry in walker {
        // An unreadable directory or dangling symlink is skipped, not fatal.
        let Ok(entry) = entry else { continue };
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
            continue;
        };
        if !is_photo_extension(ext) {
            continue;
        }

        if should_stop() {
            outcome.cancelled = true;
            return Ok(outcome);
        }

        let dir = path.parent().unwrap_or(root).to_path_buf();
        if motion_dir.as_deref() != Some(dir.as_path()) {
            motion_stems = motion_stems_in(&dir);
            motion_dir = Some(dir);
        }
        let has_motion = path
            .file_stem()
            .and_then(|stem| stem.to_str())
            .is_some_and(|stem| motion_stems.contains(&stem.to_lowercase()));

        let Ok(metadata) = entry.metadata() else { continue };
        let bytes = metadata.len();
        let mtime_secs = modified_secs(&metadata);
        let absolute = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        let id = asset_id_for(&absolute);

        // size、mtime 都得对上，而且这条记录必须**已经分过类**。
        // 少一个都不能复用：改 EXIF 不会改字节数（很多导出工具会把时间戳原样
        // 搬过去），只看 size 会把改过的照片永远钉在旧记录上；而老快照里的
        // 记录 tags 是 0，直接复用等于把「未知类别」当成结论。
        //
        // `classifier` 同样要对得上：改了分类**规则**（而不是加了一个新类别位）之后，
        // 老记录带着上一版算出来的标签，却因为「已经分过类」而永远不会被重算。
        if let Some(cached) = cache.get(&id) {
            if cached.bytes == bytes
                && cached.mtime_secs == mtime_secs
                && cached.tags & TAG_CLASSIFIED != 0
                && cached.classifier == CLASSIFIER_VERSION
            {
                on_record(cached.clone(), true);
                outcome.reused += 1;
                outcome.visited += 1;
                progress(outcome.visited);
                continue;
            }
        }

        let probe = probe_with_motion(path, has_motion);
        on_record(
            AssetRecord {
                id,
                path: absolute,
                file_name: entry.file_name().to_string_lossy().into_owned(),
                bytes,
                mtime_secs,
                width: probe.width,
                height: probe.height,
                taken_at: probe.taken_at,
                tags: probe.tags,
                classifier: CLASSIFIER_VERSION,
            },
            false,
        );
        outcome.probed += 1;
        outcome.visited += 1;
        progress(outcome.visited);
    }
    Ok(outcome)
}

/// Skips dotfiles and the known non-photo directory names.
///
/// 公开出去是给「自动发现图库目录」用的：发现逻辑必须和扫描逻辑用**同一份**
/// 跳过名单，否则它会把 `.git` 之类的目录推荐成图库，而扫描进去又什么都找不到。
pub fn is_skipped(name: &std::ffi::OsStr) -> bool {
    let Some(text) = name.to_str() else {
        // Non-UTF-8 names cannot match a skip list; keep them.
        return false;
    };
    text.starts_with('.') || SKIP_DIRS.contains(&text)
}

fn modified_secs(metadata: &std::fs::Metadata) -> i64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    static COUNTER: AtomicU32 = AtomicU32::new(0);

    /// Creates a unique temp directory and deletes it on drop, so a failing
    /// assertion never leaves anything behind in the repo or in `%TEMP%`.
    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> TempDir {
            let n = COUNTER.fetch_add(1, Ordering::SeqCst);
            let path = std::env::temp_dir().join(format!(
                "lumenfold-index-{}-{}-{}",
                std::process::id(),
                tag,
                n
            ));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).expect("create temp dir");
            TempDir(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn photo_extensions_are_recognized() {
        for ext in [
            "jpg", "jpeg", "png", "webp", "tif", "tiff", "heic", "cr2", "nef", "dng",
        ] {
            assert!(is_photo_extension(ext), "{ext} should be a photo extension");
            assert!(
                is_photo_extension(&ext.to_ascii_uppercase()),
                "{ext} should match case-insensitively"
            );
        }
        for ext in ["txt", "mp4", "zip"] {
            assert!(!is_photo_extension(ext), "{ext} is not a photo");
        }
    }

    #[test]
    fn orientation_covers_all_cases() {
        assert_eq!(orientation(0, 0), "unknown");
        assert_eq!(orientation(800, 800), "square");
        assert_eq!(orientation(1920, 1080), "landscape");
        assert_eq!(orientation(1080, 1920), "portrait");
    }

    #[test]
    fn scan_finds_only_photos_and_ids_are_stable() {
        let dir = TempDir::new("scan");

        // A real PNG: 7x5, so a non-zero probe is provable.
        let png = image::RgbImage::from_pixel(7, 5, image::Rgb([10, 20, 30]));
        png.save_with_format(dir.0.join("photo.png"), image::ImageFormat::Png)
            .expect("write png");
        std::fs::write(dir.0.join("notes.txt"), b"not a photo").expect("write txt");

        let mut seen: Vec<usize> = Vec::new();
        let first = scan(&dir.0, &mut |n| seen.push(n)).expect("scan");
        assert_eq!(seen, vec![1], "progress should fire once per photo");
        assert_eq!(first.len(), 1, "only the PNG should be indexed");
        assert_eq!(first[0].file_name, "photo.png");
        assert_eq!(first[0].width, 7);
        assert_eq!(first[0].height, 5);
        assert!(first[0].bytes > 0);
        assert_eq!(first[0].id.len(), 16);

        let second = scan(&dir.0, &mut |_| {}).expect("rescan");
        assert_eq!(second.len(), 1);
        assert_eq!(second[0].id, first[0].id, "ids must be stable across scans");
        assert_eq!(second[0].path, first[0].path);
    }

    #[test]
    fn scan_each_while_stops_as_soon_as_should_stop_flips() {
        let dir = TempDir::new("cancel");
        for i in 0..5 {
            image::RgbImage::from_pixel(2, 2, image::Rgb([1, 2, 3]))
                .save_with_format(dir.0.join(format!("p{i}.png")), image::ImageFormat::Png)
                .expect("write png");
        }

        let mut seen = Vec::new();
        // 停在一个已经会立刻返回 true 的闭包上，等价于「还没开始就取消」：
        // 一条记录都不能发出去，这正是取消后计数不该继续增长的那条不变量。
        scan_each_while(
            &dir.0,
            &mut |record| seen.push(record.file_name),
            &mut |_| {},
            &|| true,
        )
        .expect("canceled walk is not an error");
        assert!(seen.is_empty(), "canceled walk must publish nothing");

        let mut all = Vec::new();
        scan_each_while(&dir.0, &mut |r| all.push(r.file_name), &mut |_| {}, &|| false)
            .expect("uncanceled walk");
        assert_eq!(all.len(), 5);

        // 走到第 3 条时取消：剩下两条不能出现。
        // `Cell` 而不是裸变量：两个闭包同时借用这个计数，裸 `usize` 借不动。
        let counter = std::cell::Cell::new(0usize);
        let mut partial = Vec::new();
        scan_each_while(
            &dir.0,
            &mut |r| {
                counter.set(counter.get() + 1);
                partial.push(r.file_name);
            },
            &mut |_| {},
            &|| counter.get() >= 3,
        )
        .expect("partial walk");
        assert_eq!(partial.len(), 3, "stop must take effect within one file");
    }

    #[test]
    fn scan_skips_dotfiles_and_ignored_directories() {
        let dir = TempDir::new("skips");
        let nested = dir.0.join("@eaDir").join("thumb");
        std::fs::create_dir_all(&nested).expect("create nested dir");
        image::RgbImage::from_pixel(2, 2, image::Rgb([1, 2, 3]))
            .save_with_format(nested.join("ignored.png"), image::ImageFormat::Png)
            .expect("write ignored png");

        let root = image::RgbImage::from_pixel(3, 3, image::Rgb([4, 5, 6]));
        root.save_with_format(dir.0.join("kept.png"), image::ImageFormat::Png)
            .expect("write kept png");
        std::fs::write(dir.0.join(".hidden.png"), b"dotfile").expect("write dotfile");

        let records = scan(&dir.0, &mut |_| {}).expect("scan");
        assert_eq!(records.len(), 1, "only kept.png should be indexed");
        assert_eq!(records[0].file_name, "kept.png");
    }

    #[test]
    fn probe_of_unreadable_file_is_zeroed_not_fatal() {
        let dir = TempDir::new("probe");
        let path = dir.0.join("broken.png");
        std::fs::write(&path, b"this is not a png").expect("write junk");
        // 「读不到」和「没分类」是两件事，这条测试要同时守住两个都成立。
        let probed = probe(&path);
        assert_eq!((probed.width, probed.height, probed.taken_at), (0, 0, None));
        // 这一段垃圾既不可能是动图也不是全景，但它是**分过类的**——
        // 没有 `TAG_CLASSIFIED` 的话增量扫描会每一轮都重读它。
        assert_eq!(probed.tags, TAG_CLASSIFIED);
        // The junk file still carries a photo extension, so it lands in the
        // index with unknown dimensions rather than being dropped.
        let records = scan(&dir.0, &mut |_| {}).expect("scan");
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].width, 0);
        assert_eq!(records[0].height, 0);
        assert_eq!(records[0].taken_at, None);
    }

    /* ------------------------------------------------------------ 分类判定 */

    /// 组装一个最小的 GIF：`images` 个图像描述符，每个带一段 2 字节子块。
    fn gif_bytes(images: usize) -> Vec<u8> {
        let mut gif = Vec::new();
        gif.extend_from_slice(b"GIF89a");
        gif.extend_from_slice(&[1, 0, 1, 0]); // 逻辑屏幕 1x1
        gif.push(0x00); // 打包字段：没有全局颜色表
        gif.push(0x00); // 背景色索引
        gif.push(0x00); // 像素宽高比
        for _ in 0..images {
            gif.push(0x2C); // 图像描述符
            gif.extend_from_slice(&[0, 0, 0, 0, 1, 0, 1, 0]); // left/top/width/height
            gif.push(0x00); // 打包字段：没有局部颜色表
            gif.push(0x02); // LZW 最小码长
            gif.push(0x02); // 子块长度
            gif.extend_from_slice(&[0x4C, 0x01]);
            gif.push(0x00); // 子块结束
        }
        gif.push(0x3B); // trailer
        gif
    }

    /// 动图要**走块结构**数出来。
    ///
    /// 在字节流里直接搜 `0x2C` 是错的：那个值会出现在像素数据里，
    /// 一张静态图只要碰巧含有它就判成动图。这条测试用一个单帧 GIF 后面
    /// 接三个 `0x2C` 来钉住这件事。
    #[test]
    fn gif_animation_is_counted_by_walking_blocks() {
        assert!(!gif_is_animated(&gif_bytes(1)), "单帧 GIF 不是动图");
        assert!(gif_is_animated(&gif_bytes(2)), "两帧 GIF 是动图");

        let mut decoy = gif_bytes(1);
        decoy.extend_from_slice(&[0x2C, 0x2C, 0x2C]);
        assert!(!gif_is_animated(&decoy), "trailer 之后的字节不该被当成第二帧");
    }

    /// 截图判定是启发式，这条测试把两条信号和它们的边界都写下来。
    #[test]
    fn screenshot_heuristic_needs_a_name_marker_or_a_screen_sized_png() {
        // 文件名命中：尺寸和时间都不参与。
        assert!(looks_like_screenshot("Screenshot 2024-05-01.png", "png", 800, 600, Some(1)));
        assert!(looks_like_screenshot("屏幕截图 2024-05-01.png", "png", 800, 600, Some(1)));

        // 名字没线索，但「PNG + 没有拍摄时间 + 尺寸正好是某块屏幕」命中——
        // iPhone 的截图就叫 IMG_xxxx.PNG，光看名字和相机照片没区别。
        assert!(looks_like_screenshot("IMG_1234.PNG", "png", 1170, 2532, None));

        // 同样尺寸但有拍摄时间：那是照片，不是截图。
        assert!(!looks_like_screenshot("IMG_1234.PNG", "png", 1170, 2532, Some(1)));
        // 是 PNG、没有时间，但尺寸不匹配任何一块屏幕。
        assert!(!looks_like_screenshot("IMG_1234.PNG", "png", 1234, 5678, None));
        // 尺寸像屏幕，但不是 PNG。
        assert!(!looks_like_screenshot("DSC_0001.jpg", "jpg", 1920, 1080, None));
    }

    #[test]
    fn panorama_threshold_is_two_and_a_half_to_one() {
        assert!(is_panorama(1000, 400), "正好 2.5:1 算全景");
        assert!(!is_panorama(1000, 401), "差一点点就不算");
        assert!(is_panorama(400, 1000), "竖幅全景同样算");
        assert!(!is_panorama(0, 0));
        assert!(!is_panorama(1000, 0), "读不到尺寸时不能靠 0 除出个全景");
    }

    /// `classify` 必须**总是**带上 `TAG_CLASSIFIED`。
    ///
    /// 增量扫描就是靠这一位区分「这张图没有这些类别」和「这张图还没被分类过」；
    /// 少了它，老索引里的每一条都会在每一轮扫描里被重新打开一次。
    #[test]
    fn classify_always_marks_the_record_so_incremental_scan_can_tell() {
        let dir = TempDir::new("classify");
        // 路径不存在：容器头读不到，但「分过类了」这件事仍然成立。
        let tags = classify(&dir.0.join("gone.jpg"), "gone.jpg", "jpg", 100, 50, Some(1));
        assert_eq!(tags, TAG_CLASSIFIED, "没命中任何类别时只剩下分类标记");

        // RAW 与全景都只看扩展名和尺寸，不需要真的读到文件。
        let tags = classify(&dir.0.join("gone.dng"), "gone.dng", "dng", 8000, 2000, None);
        assert_eq!(tags & TAG_RAW, TAG_RAW);
        assert_eq!(tags & TAG_PANORAMA, TAG_PANORAMA);
        assert_eq!(tags & TAG_ANIMATED, 0);
        assert_eq!(tags & TAG_CLASSIFIED, TAG_CLASSIFIED);
    }

    #[test]
    fn tag_bit_only_knows_the_filterable_names() {
        assert_eq!(tag_bit("animated"), Some(TAG_ANIMATED));
        assert_eq!(tag_bit("live-photo"), Some(TAG_LIVE_PHOTO));
        assert_eq!(tag_bit("panorama"), Some(TAG_PANORAMA));
        // 分类标记位不是可以拿来筛的类别，两个名字都不该被认出来。
        assert_eq!(tag_bit("classified"), None);
        assert_eq!(tag_bit(""), None);
        assert_eq!(tag_bit("nonsense"), None);
    }

    /* ------------------------------------------------------------ 实况照片 */

    /// 实况在磁盘上就是一对同名文件。这条测试按 iCloud Photos 的真实布局摆文件。
    #[test]
    fn a_live_photo_is_a_still_plus_a_same_named_video() {
        let dir = TempDir::new("live");
        let still = dir.0.join("IMG_0001.HEIC");
        std::fs::write(&still, b"heic").expect("write still");
        std::fs::write(dir.0.join("IMG_0001.MOV"), b"qt  ").expect("write motion");

        // 比的是「同一个文件」，不是路径字符串：我们是拿自己拼出来的候选去 stat 的，
        // 返回的名字带着候选的写法（这正好也是它在 Linux 上能工作的原因——
        // 分大小写的文件系统上只有大小写完全一致才会命中）。
        // canonicalize 会给出盘上的真名，两边一比就知道有没有找错文件。
        let motion = motion_video_for(&still).expect("同名 MOV 就是实况的那一半");
        assert_eq!(
            std::fs::canonicalize(&motion).expect("canonical"),
            std::fs::canonicalize(dir.0.join("IMG_0001.MOV")).expect("canonical"),
            "找到的必须是那个 MOV，而不是同目录里别的文件"
        );

        let tags = classify(&still, "IMG_0001.HEIC", "heic", 3024, 4032, None);
        assert_eq!(tags & TAG_LIVE_PHOTO, TAG_LIVE_PHOTO, "有配对视频就该是实况");
        assert_eq!(tags & TAG_ANIMATED, 0, "实况不是 GIF，不该落进动图");
    }

    /// 扩展名的大小写不能决定认不认：iCloud 落大写 `.MOV`，导出工具落小写 `.mp4`。
    #[test]
    fn live_photo_matching_survives_extension_case() {
        let dir = TempDir::new("live-case");
        let still = dir.0.join("IMG_0002.HEIC");
        std::fs::write(&still, b"heic").expect("write still");
        std::fs::write(dir.0.join("IMG_0002.mp4"), b"ftyp").expect("write motion");

        let motion = motion_video_for(&still).expect("小写扩展名也要认");
        assert_eq!(
            std::fs::canonicalize(&motion).expect("canonical"),
            std::fs::canonicalize(dir.0.join("IMG_0002.mp4")).expect("canonical")
        );
    }

    /// 没有配对视频的 HEIC 就是一张静态 HEIC。
    ///
    /// 这一条钉住最容易走偏的地方：HEIF 是容器格式，`heic` + `mif1` 的静态照片和
    /// 实况用的是同一个容器。「按 HEIF 认实况」会把图库里每一张 iPhone 照片都算成实况。
    #[test]
    fn a_heic_without_a_sibling_video_is_not_a_live_photo() {
        let dir = TempDir::new("not-live");
        let still = dir.0.join("IMG_0003.HEIC");
        std::fs::write(&still, b"heic").expect("write still");
        // 同名的是一张 JPG（iCloud 对「已编辑」版本就是这么放的），不是视频。
        std::fs::write(dir.0.join("IMG_0003.JPG"), b"jpeg").expect("write edit");

        assert_eq!(motion_video_for(&still), None);
        let tags = classify(&still, "IMG_0003.HEIC", "heic", 4032, 3024, None);
        assert_eq!(tags & TAG_LIVE_PHOTO, 0, "同名 JPG 不是实况的那一半");
    }

    /// RAW / PNG 永远不会是实况的静态那一半，所以连目录都不用探。
    #[test]
    fn only_the_formats_apple_uses_are_probed_for_a_motion_sibling() {
        let dir = TempDir::new("live-scope");
        let png = dir.0.join("shot.png");
        std::fs::write(&png, [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]).expect("write png");
        std::fs::write(dir.0.join("shot.mov"), b"qt  ").expect("write motion");
        assert_eq!(motion_video_for(&png), None);
        // PNG 仍然是「分过类」的，分类不会因为不探这一位就整体失效。
        assert_eq!(classify(&png, "shot.png", "png", 100, 100, None) & TAG_CLASSIFIED, TAG_CLASSIFIED);
    }

    /// 扫描器用的那条路：一次 `read_dir` 换整目录的答案。
    #[test]
    fn motion_stems_collect_a_whole_directory_at_once() {
        let dir = TempDir::new("live-dir");
        std::fs::write(dir.0.join("IMG_0010.HEIC"), b"heic").expect("write");
        std::fs::write(dir.0.join("IMG_0010.MOV"), b"qt  ").expect("write");
        std::fs::write(dir.0.join("IMG_0011.HEIC"), b"heic").expect("write");
        std::fs::write(dir.0.join("other.mp4"), b"ftyp").expect("write");

        let stems = motion_stems_in(&dir.0);
        assert!(stems.contains("img_0010"), "主干按小写收，两种写法都能命中");
        assert!(!stems.contains("img_0011"), "没有配对视频的那张不该在集合里");
        assert!(stems.contains("other"));
    }

    /// 端到端：扫一个摆好的实况目录，两条记录里只有静态图那一条进图库，
    /// 而且它带着实况标记位。
    #[test]
    fn scanning_marks_the_still_half_of_a_live_photo() {
        let dir = TempDir::new("live-scan");
        std::fs::write(dir.0.join("IMG_0020.HEIC"), b"heic").expect("write still");
        std::fs::write(dir.0.join("IMG_0020.MOV"), b"qt  ").expect("write motion");
        std::fs::write(dir.0.join("IMG_0021.HEIC"), b"heic").expect("write plain");

        let records = scan(&dir.0, &mut |_| {}).expect("scan");
        assert_eq!(records.len(), 2, "视频不进图库，只有静态图进");
        let live = records
            .iter()
            .find(|record| record.file_name == "IMG_0020.HEIC")
            .expect("实况的静态那半");
        assert_eq!(live.tags & TAG_LIVE_PHOTO, TAG_LIVE_PHOTO);
        assert_eq!(live.classifier, CLASSIFIER_VERSION);

        let plain = records
            .iter()
            .find(|record| record.file_name == "IMG_0021.HEIC")
            .expect("普通静态");
        assert_eq!(plain.tags & TAG_LIVE_PHOTO, 0);
    }

    /// 「动图」现在只认 GIF。APNG 和动画 WebP 有各自实在的容器结构，
    /// 但它们不进这一格——这一格必须名副其实。
    #[test]
    fn animated_means_multi_frame_gif_and_nothing_else() {
        let dir = TempDir::new("animated");
        let gif = dir.0.join("a.gif");
        std::fs::write(&gif, gif_bytes(3)).expect("write gif");
        assert_eq!(classify(&gif, "a.gif", "gif", 4, 4, None) & TAG_ANIMATED, TAG_ANIMATED);

        let still_gif = dir.0.join("b.gif");
        std::fs::write(&still_gif, gif_bytes(1)).expect("write still gif");
        assert_eq!(
            classify(&still_gif, "b.gif", "gif", 4, 4, None) & TAG_ANIMATED,
            0,
            "单帧 GIF 是一张静态图"
        );

        let webp = dir.0.join("c.webp");
        let mut animated_webp = Vec::new();
        animated_webp.extend_from_slice(b"RIFF");
        animated_webp.extend_from_slice(&[0, 0, 0, 0]);
        animated_webp.extend_from_slice(b"WEBP");
        animated_webp.extend_from_slice(b"VP8X");
        animated_webp.extend_from_slice(&[0, 0, 0, 0]);
        animated_webp.push(0x02);
        std::fs::write(&webp, animated_webp).expect("write webp");
        assert_eq!(
            classify(&webp, "c.webp", "webp", 4, 4, None) & TAG_ANIMATED,
            0,
            "动画 WebP 不再算动图"
        );
    }

    /// GIF 之前根本不在扫描扩展名里，所以界面上那个「动图」分类筛的是别的格式，
    /// 而用户图库里躺着几百个 GIF 一个都没进库。
    #[test]
    fn gif_and_heif_are_indexed_photos_now() {
        assert!(is_photo_extension("gif"));
        assert!(is_photo_extension("GIF"));
        assert!(is_photo_extension("heif"));
    }

    /// 改了分类**规则**之后，老记录必须被重算。
    ///
    /// 老记录带着上一版算出来的 tags，而且看上去「已经分过类」——只判
    /// `TAG_CLASSIFIED` 的话，改了规则也永远扫不动它们。这一条钉住版本号。
    #[test]
    fn a_record_from_an_older_classifier_is_never_reused() {
        let dir = TempDir::new("version");
        let path = dir.0.join("IMG_0030.HEIC");
        std::fs::write(&path, b"heic").expect("write still");
        std::fs::write(dir.0.join("IMG_0030.MOV"), b"qt  ").expect("write motion");
        let metadata = std::fs::metadata(&path).expect("stat");

        let stale = probe(&path);
        assert_eq!(stale.tags & TAG_LIVE_PHOTO, TAG_LIVE_PHOTO, "新规则本身要能认出实况");
        let id = asset_id_for(&path);
        let cache = HashMap::from([(
            id.clone(),
            AssetRecord {
                id,
                path: path.clone(),
                file_name: "IMG_0030.HEIC".into(),
                bytes: metadata.len(),
                mtime_secs: modified_secs(&metadata),
                width: stale.width,
                height: stale.height,
                taken_at: stale.taken_at,
                // 上一版规则：连实况这一位都不知道，所以只有「已分类」。
                tags: TAG_CLASSIFIED,
                classifier: CLASSIFIER_VERSION - 1,
            },
        )]);

        let outcome =
            scan_each_while_cached(&dir.0, &cache, &mut |_, _| {}, &mut |_| {}, &|| false)
                .expect("cached scan");
        assert_eq!(outcome.reused, 0, "版本号对不上的记录必须重算");
        assert_eq!(outcome.probed, 1);
    }

    /// 真实图库里的实况取证。
    ///
    /// 和下面那条真实 HEIC 一样：绝对路径没法做成可移植的 fixture，所以 `#[ignore]`，
    /// 样本不在时安静跳过。
    ///
    /// **只抽查 handful 个文件，不扫整库。** 一整库 12,549 个 HEIC 每个都要过一遍
    /// WIC，debug 构建下那是几十分钟——一条「取证」用例不该跑这么久。这里要证明的
    /// 只是判据本身：真机上摆着的那一对找得到，而没配对的那些不误报。
    #[test]
    #[ignore = "需要本机 iCloud 图库里的真实实况样本"]
    fn recognises_real_live_photos_in_an_icloud_library() {
        const ROOT: &str = r"D:\Users\Lemostic\Pictures\iCloud Photos\Photos";
        let root = Path::new(ROOT);
        if !root.is_dir() {
            println!("SKIP: 没有找到真实 iCloud 目录 {ROOT}");
            return;
        }

        let motion = motion_stems_in(root);
        println!("iCloud 取证：{ROOT} 下有 {} 段实况视频", motion.len());
        assert!(!motion.is_empty(), "样本目录里应该有配对的视频");

        // `read_dir` 的顺序既不是文件名序也不是拍摄序，头 200 个很可能整段都是
        // 没有配对视频的那一类（iCloud 同名副本是 IMG_0001(1).HEIC 这种）。所以先把
        // 所有 HEIC 收齐，再**跨整份名单等距抽样**——这一步只有 read_dir，不开文件。
        let heics: Vec<PathBuf> = std::fs::read_dir(root)
            .expect("read")
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                path.extension()
                    .and_then(|ext| ext.to_str())
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("heic"))
            })
            .collect();
        assert!(!heics.is_empty(), "样本目录里应该有 HEIC");

        let stride = (heics.len() / 200).max(1);
        let mut checked = 0usize;
        let mut found = 0usize;
        for path in heics.iter().step_by(stride) {
            let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or_default();
            let motion_path = motion_video_for(path);
            assert_eq!(
                motion_path.is_some(),
                motion.contains(&stem.to_lowercase()),
                "{stem}: motion_video_for 和目录级答案必须一致"
            );
            if motion_path.is_some() {
                found += 1;
            }
            checked += 1;
        }

        println!(
            "抽查 {checked}/{} 个 HEIC，其中 {found} 个是实况",
            heics.len()
        );
        assert!(checked > 0, "样本目录里应该有 HEIC");
        assert!(found > 0, "抽查到的这些里应该至少有一个实况");
    }

    /// 真实 iPhone HEIC 的探测取证。
    ///
    /// 绝对路径不可能做成可移植的 fixture，所以这条测试 `#[ignore]`，
    /// 由 `cargo test -- --ignored --nocapture` 显式跑，样本不在时安静跳过。
    /// 它守的是这次修复的两半：尺寸来自 WIC，日期来自 `kamadak-exif` 的 ISOBMFF 解析。
    #[test]
    #[ignore = "需要本机 iCloud 图库里的真实 HEIC 样本"]
    fn probes_a_real_heic_when_one_is_available() {
        const SAMPLE: &str = r"D:\Users\lemostic\Pictures\iCloud Photos\Photos\IMG_0001.HEIC";
        let path = Path::new(SAMPLE);
        if !path.is_file() {
            println!("SKIP: 没有找到真实 HEIC 样本");
            return;
        }

        let probed = probe(path);
        println!(
            "probe({SAMPLE}) -> {}x{}, taken_at={:?}",
            probed.width, probed.height, probed.taken_at
        );

        // 修复前这两项都是 0：`image` 没有 HEIF 解码器，尺寸永远读不出来。
        assert!(probed.width > 0, "HEIC 的宽度必须是真值，不能是 0");
        assert!(probed.height > 0, "HEIC 的高度必须是真值，不能是 0");
        // 修复前这里也是 None：白名单只放行 JPEG/TIFF。
        assert!(
            probed.taken_at.is_some(),
            "iPhone HEIC 里带着 EXIF 拍摄时间，不该读不出来"
        );
        // 2010 年之后、2100 年之前：只排除明显解析错的答案。
        let seconds = probed.taken_at.expect("checked above");
        assert!(
            (1_262_304_000..4_102_444_800).contains(&seconds),
            "拍摄时间 {seconds} 不在合理区间"
        );

        let tag = orientation(probed.width, probed.height);
        println!("orientation -> {tag}");
    }

    #[test]
    fn an_unchanged_photo_is_reused_without_reopening_it() {        let dir = TempDir::new("cached");
        image::RgbImage::from_pixel(7, 5, image::Rgb([10, 20, 30]))
            .save_with_format(dir.0.join("photo.png"), image::ImageFormat::Png)
            .expect("write png");

        let first = scan(&dir.0, &mut |_| {}).expect("first scan");
        let cache: HashMap<String, AssetRecord> =
            first.iter().map(|r| (r.id.clone(), r.clone())).collect();

        let mut delivered = Vec::new();
        let outcome = scan_each_while_cached(
            &dir.0,
            &cache,
            &mut |record, from_cache| delivered.push((record, from_cache)),
            &mut |_| {},
            &|| false,
        )
        .expect("cached walk");

        assert_eq!(outcome.visited, 1);
        assert_eq!(outcome.reused, 1, "nothing changed, so nothing should be reopened");
        assert_eq!(outcome.probed, 0, "reprobing is the whole cost this avoids");
        assert!(!outcome.cancelled);

        assert_eq!(delivered.len(), 1, "both cases are delivered so ids stay countable");
        let (record, from_cache) = delivered.remove(0);
        assert!(from_cache, "the caller must be able to tell reused from fresh");
        assert_eq!(record, first[0], "a reused record must be handed back verbatim");
    }

    /// 改过 EXIF 的照片字节数常常一模一样（导出工具会把时间戳原样搬过去）。
    ///
    /// 只看 mtime 会漏掉原地改写，只看 size 会漏掉「恢复过时间戳的改写」；
    /// 两个都对不上才允许复用——少复用一次只是慢一次，多复用一次就一直显示
    /// 过期的尺寸和拍摄时间，而后者是用户看得见的错。
    #[test]
    fn bytes_are_checked_too_because_a_rewrite_can_restore_the_timestamp() {
        let dir = TempDir::new("rewrite");
        let path = dir.0.join("photo.png");
        image::RgbImage::from_pixel(7, 5, image::Rgb([10, 20, 30]))
            .save_with_format(&path, image::ImageFormat::Png)
            .expect("write png");

        let first = scan(&dir.0, &mut |_| {}).expect("first scan");
        let cache: HashMap<String, AssetRecord> =
            first.iter().map(|r| (r.id.clone(), r.clone())).collect();
        let original_mtime = std::fs::metadata(&path).expect("stat").modified().expect("mtime");

        // 换成一张字节数不同的图，然后把修改时间**按回原来的值**。
        image::RgbImage::from_pixel(9, 5, image::Rgb([10, 20, 30]))
            .save_with_format(&path, image::ImageFormat::Png)
            .expect("rewrite png");
        std::fs::File::options()
            .write(true)
            .open(&path)
            .expect("open for touch")
            .set_modified(original_mtime)
            .expect("restore mtime");

        assert_ne!(
            std::fs::metadata(&path).expect("stat").len(),
            first[0].bytes,
            "the rewrite must change the byte count for this test to mean anything",
        );
        assert_eq!(
            std::fs::metadata(&path).expect("stat").modified().expect("mtime"),
            original_mtime,
            "the timestamp was deliberately restored",
        );

        let mut latest = Vec::new();
        let outcome = scan_each_while_cached(
            &dir.0,
            &cache,
            &mut |record, from_cache| latest.push((record, from_cache)),
            &mut |_| {},
            &|| false,
        )
        .expect("cached walk");

        assert_eq!(outcome.reused, 0, "mtime alone must not be trusted");
        assert_eq!(outcome.probed, 1);
        assert_eq!(latest[0].1, false, "a fresh probe must be reported as fresh");
        assert_eq!(latest[0].0.width, 9, "the new dimensions have to be picked up");
    }

    /// 被删掉的文件不会出现在结果里——这是调用方能把外部删除踢出索引的依据。
    #[test]
    fn a_cached_walk_reports_only_the_files_that_still_exist() {
        let dir = TempDir::new("prune");
        for name in ["a.png", "b.png"] {
            image::RgbImage::from_pixel(3, 3, image::Rgb([4, 5, 6]))
                .save_with_format(dir.0.join(name), image::ImageFormat::Png)
                .expect("write png");
        }
        let first = scan(&dir.0, &mut |_| {}).expect("first scan");
        let cache: HashMap<String, AssetRecord> =
            first.iter().map(|r| (r.id.clone(), r.clone())).collect();

        std::fs::remove_file(dir.0.join("b.png")).expect("delete b");

        let mut names = Vec::new();
        let outcome = scan_each_while_cached(
            &dir.0,
            &cache,
            &mut |record, _| names.push(record.file_name),
            &mut |_| {},
            &|| false,
        )
        .expect("cached walk");

        assert_eq!(outcome.reused, 1, "the surviving file was unchanged");
        assert_eq!(names, vec!["a.png"], "the deleted file must not be reported");
    }

    #[test]
    fn a_cached_walk_still_stops_on_cancellation() {
        let dir = TempDir::new("cached-cancel");
        for i in 0..4 {
            image::RgbImage::from_pixel(2, 2, image::Rgb([1, 2, 3]))
                .save_with_format(dir.0.join(format!("p{i}.png")), image::ImageFormat::Png)
                .expect("write png");
        }
        let cache: HashMap<String, AssetRecord> = scan(&dir.0, &mut |_| {})
            .expect("first scan")
            .into_iter()
            .map(|r| (r.id.clone(), r))
            .collect();

        let outcome = scan_each_while_cached(
            &dir.0,
            &cache,
            &mut |_, _| {},
            &mut |_| {},
            &|| true,
        )
        .expect("canceled walk is not an error");

        assert!(outcome.cancelled, "取消不是错误，但必须被说出来");
        assert_eq!(outcome.visited, 0);
    }

    #[test]
    fn parses_exif_datetimes() {
        // 2021-03-04T05:06:07Z == 1614834367
        assert_eq!(
            parse_exif_datetime(b"2021:03:04 05:06:07\0"),
            Some(1_614_834_367)
        );
        // Date only: midnight UTC, 2021-03-04.
        assert_eq!(parse_exif_datetime(b"2021:03:04"), Some(1_614_816_000));
        // Truncated to HH:MM: seconds default to zero.
        assert_eq!(parse_exif_datetime(b"2021:03:04 05:06"), Some(1_614_834_360));
        assert_eq!(parse_exif_datetime(b"not a date"), None);
        assert_eq!(parse_exif_datetime(b"2021:13:04 00:00:00"), None);
        assert_eq!(parse_exif_datetime(b""), None);
    }
}
