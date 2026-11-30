//! 人像识别的端到端实测：检测 → 对齐 → 嵌入 → 聚类，跑真实权重。
//!
//! 用法：
//! ```text
//! set ORT_DYLIB_PATH=<repo>/apps/desktop/src-tauri/resources/onnxruntime.dll
//! cargo run --release --example facebench -- <照片目录> <模型目录>
//! ```
//! 模型目录里要有 `yunet-face-detect.onnx` 与 `arcface-face-embed.onnx`
//! （与 `models::weight_file` 的落盘命名一致）。
//!
//! 输出：每张照片的检出人脸（框、分数），然后是聚类结果（几簇、每簇几张脸）。
//! 这是「修好人像识别」的验收口径：光看代码不算，要真的认得出谁是谁。

use std::path::{Path, PathBuf};
use std::time::Instant;

use lumenfold_desktop_lib::faces::{analyze_paths, cluster_report, FaceRecord};

fn main() {
    let mut args = std::env::args().skip(1);
    let (Some(photo_dir), Some(model_dir)) = (args.next(), args.next()) else {
        eprintln!("usage: facebench <photo-dir> <model-dir>");
        std::process::exit(2);
    };

    let detect = Path::new(&model_dir).join("yunet-face-detect.onnx");
    let embed = Path::new(&model_dir).join("arcface-face-embed.onnx");
    for model in [&detect, &embed] {
        if !model.exists() {
            eprintln!("missing weight: {}", model.display());
            std::process::exit(2);
        }
    }

    let assets = collect(Path::new(&photo_dir));
    if assets.is_empty() {
        eprintln!("no photos under {photo_dir}");
        std::process::exit(2);
    }
    println!("{} 张照片，权重：{}", assets.len(), model_dir);

    let started = Instant::now();
    let faces = match analyze_paths(&detect, &embed, &assets) {
        Ok(faces) => faces,
        Err(err) => {
            eprintln!("analysis failed: {err}");
            std::process::exit(1);
        }
    };
    let elapsed = started.elapsed();

    // 每张照片的检出情况。
    println!("\n=== 检测 ===");
    for (id, path) in &assets {
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or(id);
        let mine: Vec<&FaceRecord> = faces.iter().filter(|face| &face.asset_id == id).collect();
        if mine.is_empty() {
            println!("  {name:<20} 没有人脸");
        }
        for face in mine {
            println!(
                "  {name:<20} box=({:.3},{:.3} {:.3}x{:.3}) score={:.3}",
                face.box_[0], face.box_[1], face.box_[2], face.box_[3], face.score
            );
            // 五个关键点的**归一化坐标**。用它核对顺序语义：
            // 正脸照片里，被摄者的右眼落在图像的左侧（x 更小）。
            let points: Vec<String> = face
                .landmarks
                .iter()
                .map(|point| format!("({:.3},{:.3})", point[0], point[1]))
                .collect();
            println!("      kps: {}", points.join(" "));
        }
    }

    // 聚类。
    println!("\n=== 聚类 ===");
    let report = cluster_report(faces.clone());
    println!("{} 张人脸 → {} 个人物", faces.len(), report.len());
    for (person, members) in &report {
        println!(
            "  {:<8} faces={:<3} assets={:<3} cover={}",
            person.id,
            person.face_count,
            person.asset_count,
            person.cover_asset_id.as_deref().unwrap_or("-"),
        );
        // 这一簇出现在哪些照片上——「谁是谁」靠这一行肉眼核对。
        println!("           成员：{}", members.join(", "));
    }

    // 相似度矩阵：人像识别能不能用，全看这一张表。
    // 同一个人的脸之间应该明显高于不同人之间；如果同人和异人混在一个区间里，
    // 就不是阈值问题，而是嵌入本身出了问题。
    println!("\n=== 两两余弦相似度 ===");
    let labels: Vec<String> = faces
        .iter()
        .map(|face| {
            let name = assets
                .iter()
                .find(|(id, _)| id == &face.asset_id)
                .and_then(|(_, path)| path.file_name())
                .and_then(|name| name.to_str())
                .unwrap_or(&face.asset_id)
                .trim_end_matches(".jpg")
                .to_string();
            format!("{name}")
        })
        .collect();
    print!("            ");
    for label in &labels {
        print!("{:>12}", truncate(label, 11));
    }
    println!();
    for (i, face) in faces.iter().enumerate() {
        print!("{:>11} ", truncate(&labels[i], 11));
        for other in &faces {
            let similarity = cosine(&dequantize(&face.embedding), &dequantize(&other.embedding));
            print!("{similarity:>12.3}");
        }
        println!();
    }

    println!(
        "\n总耗时 {:.1}s（{:.0} ms/张）",
        elapsed.as_secs_f64(),
        elapsed.as_secs_f64() * 1000.0 / assets.len() as f64
    );
}

fn truncate(text: &str, width: usize) -> String {
    if text.chars().count() <= width {
        text.to_string()
    } else {
        text.chars().take(width).collect()
    }
}

/// 与 `faces` 模块同一条余弦定义。示例程序只做核对，不复刻聚类逻辑。
fn cosine(a: &[f32], b: &[f32]) -> f32 {
    a.iter().zip(b.iter()).map(|(x, y)| x * y).sum()
}

fn dequantize(vector: &[i8]) -> Vec<f32> {
    vector.iter().map(|v| *v as f32 / 127.0).collect()
}

fn collect(root: &Path) -> Vec<(String, PathBuf)> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    let mut paths: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.extension()
                .and_then(|ext| ext.to_str())
                .map(|ext| matches!(ext.to_ascii_lowercase().as_str(), "jpg" | "jpeg" | "png"))
                .unwrap_or(false)
        })
        .collect();
    paths.sort();
    paths
        .into_iter()
        .map(|path| {
            let id = path
                .file_stem()
                .and_then(|stem| stem.to_str())
                .unwrap_or_default()
                .to_string();
            (id, path)
        })
        .collect()
}
