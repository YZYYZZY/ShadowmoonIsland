/* Shadowmoon Island · Rust 后端
 *
 * 一块常驻屏幕顶部的「岛」。三根支柱：
 * 1) 鼠标穿透与悬停检测——空闲时点击直接穿透到下层窗口，鼠标摸到岛上才接管。
 * 2) SMTC 媒体会话——抓任意播放器（网易云/QQ音乐/浏览器），读元数据、控播放。
 * 3) 协作总线——订阅 Drop/Download/Player/Todo 的事件，在岛上排队显示。
 *
 * 铁律：总线不在、SMTC 不可用、设置文件坏了，岛都还能显示时间和事件。
 */

use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{Emitter, Manager, WebviewWindow, Window};

/* ================= 窗口控制 ================= */

#[tauri::command]
fn win_close(window: Window) -> Result<(), String> {
    window.close().map_err(|e| e.to_string())
}

/// 前端决定展开多大，这里只负责改尺寸并把窗口钉在顶部居中。
#[tauri::command]
fn island_resize(window: WebviewWindow, width: f64, height: f64, top: f64) -> Result<(), String> {
    let monitor = window
        .current_monitor()
        .map_err(|e| e.to_string())?
        .ok_or("找不到显示器")?;
    let scale = monitor.scale_factor();
    let screen_w = monitor.size().width as f64 / scale;
    let x = ((screen_w - width) / 2.0).max(0.0);
    window
        .set_size(tauri::LogicalSize::new(width, height))
        .map_err(|e| e.to_string())?;
    window
        .set_position(tauri::LogicalPosition::new(x, top))
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// 空闲态主动放开鼠标（让点击穿透），交互态收回。
#[tauri::command]
fn island_passthrough(window: WebviewWindow, on: bool) -> Result<(), String> {
    window
        .set_ignore_cursor_events(on)
        .map_err(|e| e.to_string())
}

/* ================= 共享偏好 ================= */

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(default)]
struct Prefs {
    theme: String,
    locale: String,
}

impl Default for Prefs {
    fn default() -> Self {
        Self { theme: "dark".into(), locale: "zh".into() }
    }
}

fn prefs_path() -> PathBuf {
    let base = std::env::var("LOCALAPPDATA").unwrap_or_else(|_| ".".into());
    PathBuf::from(base).join("Shadowmoon").join("prefs.json")
}

#[tauri::command]
fn prefs_get() -> Option<Prefs> {
    let text = fs::read_to_string(prefs_path()).ok()?;
    serde_json::from_str::<Prefs>(text.trim_start_matches('\u{feff}')).ok()
}

#[tauri::command]
fn prefs_set(prefs: Prefs) -> Result<(), String> {
    let normalized = Prefs {
        theme: match prefs.theme.as_str() {
            "light" | "system" => prefs.theme.clone(),
            _ => "dark".into(),
        },
        locale: if prefs.locale == "en" { "en".into() } else { "zh".into() },
    };
    let path = prefs_path();
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(&normalized).map_err(|e| e.to_string())?;
    fs::write(path, text).map_err(|e| e.to_string())
}

/* ================= 岛设置 ================= */

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Settings {
    /// 距屏幕顶部的像素
    top_offset: f64,
    /// 整体不透明度 0.5~1
    opacity: f64,
    /// 收起态宽度
    idle_width: f64,
    /// 是否自动隐藏（未实现前先存着）
    auto_hide: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self { top_offset: 6.0, opacity: 0.96, idle_width: 320.0, auto_hide: false }
    }
}

fn settings_path() -> PathBuf {
    // 测试可覆盖：SHADOWMOON_DATA_DIR 优先级最高，避免污染真实配置
    if let Ok(dir) = std::env::var("SHADOWMOON_DATA_DIR") {
        return PathBuf::from(dir).join("island.json");
    }
    let base = std::env::var("LOCALAPPDATA").unwrap_or_else(|_| ".".into());
    PathBuf::from(base).join("Shadowmoon").join("island.json")
}

#[tauri::command]
fn settings_get() -> Settings {
    let Ok(text) = fs::read_to_string(settings_path()) else { return Settings::default() };
    serde_json::from_str::<Settings>(text.trim_start_matches('\u{feff}')).unwrap_or_default()
}

#[tauri::command]
fn settings_set(s: Settings) -> Result<Settings, String> {
    let normalized = Settings {
        top_offset: s.top_offset.clamp(0.0, 200.0),
        opacity: s.opacity.clamp(0.5, 1.0),
        idle_width: s.idle_width.clamp(200.0, 520.0),
        auto_hide: s.auto_hide,
    };
    let path = settings_path();
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(&normalized).map_err(|e| e.to_string())?;
    fs::write(path, text).map_err(|e| e.to_string())?;
    Ok(normalized)
}

/* ================= 光标位置 ================= */

/// 返回光标在屏幕上的物理坐标（像素）。
fn cursor_pos() -> Option<(f64, f64)> {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
    let mut p = POINT::default();
    if unsafe { GetCursorPos(&mut p) }.is_ok() {
        Some((p.x as f64, p.y as f64))
    } else {
        None
    }
}

/// 光标是否落在窗口矩形内（都换算成物理像素比较）。
fn cursor_inside(window: &WebviewWindow) -> bool {
    let Some((cx, cy)) = cursor_pos() else { return false };
    let Ok(pos) = window.outer_position() else { return false };
    let Ok(size) = window.inner_size() else { return false };
    let (x, y) = (pos.x as f64, pos.y as f64);
    let (w, h) = (size.width as f64, size.height as f64);
    cx >= x && cx <= x + w && cy >= y && cy <= y + h
}

/* ================= SMTC 媒体会话 ================= */

#[derive(Debug, Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
struct MediaInfo {
    title: String,
    artist: String,
    album: String,
    playing: bool,
    position_ms: u64,
    duration_ms: u64,
    /// 播放器名（如「网易云音乐」），取自会话 SourceAppUserModelId
    source: String,
}

/// 读一次当前媒体会话。没有会话/系统不支持时返回 None。
fn media_read() -> Option<MediaInfo> {
    use windows::Media::Control::GlobalSystemMediaTransportControlsSessionManager;

    let mgr = GlobalSystemMediaTransportControlsSessionManager::RequestAsync()
        .ok()?
        .join()
        .ok()?;
    let session = mgr.GetCurrentSession().ok()?;

    let props = session.TryGetMediaPropertiesAsync().ok()?.join().ok()?;
    let title = props.Title().map(|s| s.to_string()).unwrap_or_default();
    if title.trim().is_empty() {
        return None;
    }
    let artist = props.Artist().map(|s| s.to_string()).unwrap_or_default();
    let album = props.AlbumTitle().map(|s| s.to_string()).unwrap_or_default();

    let playing = session
        .GetPlaybackInfo()
        .ok()
        .and_then(|i| i.PlaybackStatus().ok())
        .map(|s| s == windows::Media::Control::GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing)
        .unwrap_or(false);

    let (position_ms, duration_ms) = session
        .GetTimelineProperties()
        .ok()
        .map(|t| {
            let pos = t.Position().map(|d| d.Duration as u64 / 10_000).unwrap_or(0);
            let end = t.EndTime().map(|d| d.Duration as u64 / 10_000).unwrap_or(0);
            (pos, end)
        })
        .unwrap_or((0, 0));

    let source = session.SourceAppUserModelId().map(|s| s.to_string()).unwrap_or_default();

    Some(MediaInfo { title, artist, album, playing, position_ms, duration_ms, source })
}

/// 对当前会话执行一次控制动作。
fn media_control(action: &str) -> Result<(), String> {
    use windows::Media::Control::GlobalSystemMediaTransportControlsSessionManager;

    let mgr = GlobalSystemMediaTransportControlsSessionManager::RequestAsync()
        .map_err(|e| e.to_string())?
        .join()
        .map_err(|e| e.to_string())?;
    let session = mgr.GetCurrentSession().map_err(|_| "没有活动的媒体会话")?;

    match action {
        "play" => {
            session.TryPlayAsync().map_err(|e| e.to_string())?
                .join().map_err(|e| e.to_string())?;
            Ok(())
        }
        "pause" => {
            session.TryPauseAsync().map_err(|e| e.to_string())?
                .join().map_err(|e| e.to_string())?;
            Ok(())
        }
        "toggle" => {
            let playing = session
                .GetPlaybackInfo()
                .ok()
                .and_then(|i| i.PlaybackStatus().ok())
                .map(|s| s == windows::Media::Control::GlobalSystemMediaTransportControlsSessionPlaybackStatus::Playing)
                .unwrap_or(false);
            if playing {
                session.TryPauseAsync().map_err(|e| e.to_string())?
                    .join().map_err(|e| e.to_string())?;
            } else {
                session.TryPlayAsync().map_err(|e| e.to_string())?
                    .join().map_err(|e| e.to_string())?;
            }
            Ok(())
        }
        "next" => {
            session.TrySkipNextAsync().map_err(|e| e.to_string())?
                .join().map_err(|e| e.to_string())?;
            Ok(())
        }
        "prev" => {
            session.TrySkipPreviousAsync().map_err(|e| e.to_string())?
                .join().map_err(|e| e.to_string())?;
            Ok(())
        }
        _ => Err(format!("未知动作：{action}")),
    }
}

#[tauri::command]
fn media_now() -> Option<MediaInfo> {
    media_read()
}

#[tauri::command]
fn media_act(action: String) -> Result<(), String> {
    media_control(&action)
}

/* ================= 总线事件 ================= */

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct IslandEvent {
    id: u64,
    /// 归一化后的类别：drop / download / player / todo / bus
    kind: String,
    /// 一行摘要（前端直接显示）
    text: String,
    /// 原始 data，前端需要细节时用
    data: serde_json::Value,
    ts: u64,
}

/// 把总线事件翻译成「岛上能看懂的一句话」。
fn to_island_event(ev: &shadowmoon_bus::Event) -> Option<IslandEvent> {
    let (kind, text) = match ev.topic.as_str() {
        "drop.received" => {
            let files = ev.data.get("files").and_then(|v| v.as_u64()).unwrap_or(0);
            let peer = ev.data.get("peer").and_then(|v| v.as_str()).unwrap_or("对方");
            ("drop", format!("{peer} 传来 {files} 个文件"))
        }
        "download.done" => {
            let name = ev.data.get("name").and_then(|v| v.as_str()).unwrap_or("文件");
            ("download", format!("下载完成：{name}"))
        }
        "player.playing" => {
            let title = ev.data.get("title").and_then(|v| v.as_str()).unwrap_or("媒体");
            ("player", format!("正在播放 {title}"))
        }
        "todo.changed" => ("todo", "待办已更新".to_string()),
        "todo.focus" => {
            let title = ev.data.get("title").and_then(|v| v.as_str()).unwrap_or("任务");
            ("todo", format!("当前任务：{title}"))
        }
        t if t.starts_with("cmd.") || t.starts_with("reply.") => return None,
        t if t.ends_with(".ready") => return None,
        other => ("bus", other.to_string()),
    };
    Some(IslandEvent {
        id: ev.id,
        kind: kind.to_string(),
        text,
        data: ev.data.clone(),
        ts: if ev.ts > 0 { ev.ts } else { now_ms() },
    })
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/* ================= 入口 ================= */

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .setup(|app| {
            let window = app
                .get_webview_window("main")
                .ok_or("找不到主窗口")?;

            // 初始位置：顶部居中
            let s = settings_get();
            let _ = island_resize(window.clone(), s.idle_width, 44.0, s.top_offset);
            // 一开始就穿透，不挡鼠标
            let _ = window.set_ignore_cursor_events(true);

            // ---- 悬停轮询：鼠标进岛则接管，离开则放手 ----
            let hover_win = window.clone();
            let inside = Arc::new(AtomicBool::new(false));
            let inside_bg = inside.clone();
            thread::spawn(move || loop {
                let now_inside = cursor_inside(&hover_win);
                if now_inside != inside_bg.load(Ordering::Relaxed) {
                    inside_bg.store(now_inside, Ordering::Relaxed);
                    // 进入岛 -> 取消穿透；离开 -> 恢复穿透
                    let _ = hover_win.set_ignore_cursor_events(!now_inside);
                    let _ = hover_win.emit("island:hover", now_inside);
                }
                thread::sleep(Duration::from_millis(60));
            });

            // ---- 媒体轮询：每秒读一次 SMTC，变了才推 ----
            let media_win = window.clone();
            thread::spawn(move || {
                let mut last = String::new();
                loop {
                    if let Some(info) = media_read() {
                        let key = format!(
                            "{}|{}|{}|{}|{}",
                            info.title, info.artist, info.playing, info.position_ms / 1000, info.duration_ms
                        );
                        if key != last {
                            last = key;
                            let _ = media_win.emit("island:media", &info);
                        }
                    } else if last != "none" {
                        last = "none".to_string();
                        let _ = media_win.emit("island:media", Option::<MediaInfo>::None);
                    }
                    thread::sleep(Duration::from_millis(1000));
                }
            });

            // ---- 总线订阅：把兄弟应用的事件搬上岛 ----
            let bus_win = app.handle().clone();
            let client = shadowmoon_bus::Client::new("island", "Island", &["island", "notify"]);
            std::thread::spawn(move || {
                let _ = client.hello();
                let _ = client.publish("island.ready", serde_json::json!({ "v": 1 }));
                let mut since = 0u64;
                loop {
                    let (events, next) = client.poll_with(since, 5_000);
                    since = next.max(since);
                    for ev in events {
                        // 自己发的不上岛
                        if ev.from == "island" {
                            continue;
                        }
                        if let Some(item) = to_island_event(&ev) {
                            let _ = bus_win.emit("island:event", &item);
                        }
                    }
                    if !client.hello() {
                        thread::sleep(Duration::from_secs(3));
                    }
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            win_close,
            island_resize,
            island_passthrough,
            prefs_get,
            prefs_set,
            settings_get,
            settings_set,
            media_now,
            media_act
        ])
        .run(tauri::generate_context!())
        .expect("error while running Shadowmoon Island");
}

/* ================= 单元测试 ================= */

#[cfg(test)]
mod tests {
    use super::*;

    /// 串行锁：SHADOWMOON_DATA_DIR 是进程级环境变量，并行跑会互相踩。
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn temp_settings(tag: &str) -> std::sync::MutexGuard<'static, ()> {
        let guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join(".test-tmp")
            .join(format!("{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        std::env::set_var("SHADOWMOON_DATA_DIR", &dir);
        guard
    }

    #[test]
    fn settings_clamp_out_of_range() {
        let _g = temp_settings("clamp");
        // 越界值应被夹到合理范围，而不是原样落盘
        let s = settings_set(Settings {
            top_offset: 9999.0,
            opacity: 0.1,
            idle_width: 50.0,
            auto_hide: true,
        })
        .unwrap();
        assert_eq!(s.top_offset, 200.0);
        assert_eq!(s.opacity, 0.5);
        assert_eq!(s.idle_width, 200.0);
        assert!(s.auto_hide);
    }

    #[test]
    fn settings_roundtrip() {
        let _g = temp_settings("roundtrip");
        let s = settings_set(Settings {
            top_offset: 12.0,
            opacity: 0.8,
            idle_width: 360.0,
            auto_hide: false,
        })
        .unwrap();
        let back = settings_get();
        assert_eq!(back.top_offset, s.top_offset);
        assert_eq!(back.idle_width, 360.0);
    }

    #[test]
    fn translates_bus_events_to_lines() {
        let ev = shadowmoon_bus::Event {
            v: 1,
            id: 7,
            topic: "drop.received".into(),
            from: "drop".into(),
            ts: 1000,
            data: serde_json::json!({ "files": 3, "peer": "书房-Mac" }),
        };
        let item = to_island_event(&ev).expect("应能翻译");
        assert_eq!(item.kind, "drop");
        assert!(item.text.contains("书房-Mac"));
        assert!(item.text.contains('3'));

        // 命令与心跳不该上岛
        let cmd = shadowmoon_bus::Event {
            v: 1,
            id: 8,
            topic: "cmd.island".into(),
            from: "hub".into(),
            ts: 1,
            data: serde_json::json!({}),
        };
        assert!(to_island_event(&cmd).is_none());

        let ready = shadowmoon_bus::Event {
            v: 1,
            id: 9,
            topic: "player.ready".into(),
            from: "player".into(),
            ts: 1,
            data: serde_json::json!({}),
        };
        assert!(to_island_event(&ready).is_none());
    }

    #[test]
    fn unknown_topic_falls_back_to_raw() {
        let ev = shadowmoon_bus::Event {
            v: 1,
            id: 10,
            topic: "zip.done".into(),
            from: "zip".into(),
            ts: 1,
            data: serde_json::json!({}),
        };
        let item = to_island_event(&ev).unwrap();
        assert_eq!(item.kind, "bus");
        assert_eq!(item.text, "zip.done");
    }
}
