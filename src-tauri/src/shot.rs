//! 截图：全局快捷键 → 主屏截屏 → 全屏覆盖窗框选 → 复制 / 保存 / 发聊天 / 钉在桌面。
//!
//! 分工刻意写死：**Rust 只负责「拍一张」和「开窗」**，框选、裁剪、遮罩全在前端
//! （`js/shot.html`）。这样裁剪出来的像素只有前端那一份，不会出现「Rust 按物理
//! 像素裁、前端按 CSS 像素框」两套坐标对不上、截出来偏一截的情况。
//!
//! 拍屏走各平台系统自带能力（mac 的 `screencapture` / Windows 的 PowerShell +
//! System.Drawing），不引 `image` / `xcap` 那套解码依赖：这个项目只需要一张 PNG
//! 和它的宽高，PNG 头里本来就有宽高（见 `png_size`）。

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

/// 出厂快捷键，跟 Mac 版微信截图的 ⌥A 对齐。
///
/// 不用 ⌘⇧A：那个是访达「应用程序」的快捷键，全局抢过来会让访达里少一条常用的；
/// ⚠ 这个值在前端也有两份硬编码（恢复默认按钮、设置页提示），改这里要一起改
pub const DEFAULT_HOTKEY: &str = "Alt+A";

/// 覆盖窗的 label。全应用只允许一个，重复触发只把它提到前面并重拍一张
pub const OVERLAY_LABEL: &str = "shot";

/// 钉图窗口的 label 前缀，后面跟序号（`pin-1`、`pin-2`…）。
/// capabilities 里按 `pin-*` 放行，所以这个前缀不能随便改
const PIN_PREFIX: &str = "pin-";

/// 最近一次截屏。快捷键按下时先拍、再开窗 —— 顺序反了就会把覆盖窗自己拍进去
pub struct ShotBuffer(Mutex<Option<Shot>>);

impl Default for ShotBuffer {
    fn default() -> Self {
        Self(Mutex::new(None))
    }
}

struct Shot {
    png: Vec<u8>,
    /// 物理像素（PNG 自己的尺寸）
    width: u32,
    height: u32,
    /// 屏幕缩放比（Retina 屏是 2.0），前端按它把 CSS 像素换算成原图像素
    scale: f64,
}

/// 钉图窗口 → 它显示的图片路径。不用「URL 带 query」传路径：
/// `WebviewUrl::App` 会把 `?` 编码成 %3F，query 直接失效（踩过一次），
/// 而这类失败的表现是钉图窗一片空白，看不出是编码问题
#[derive(Default)]
pub struct PinPaths(Mutex<std::collections::HashMap<String, String>>);

#[derive(Serialize)]
pub struct ShotData {
    data_url: String,
    width: u32,
    height: u32,
    scale: f64,
}

/* --------------------------------------------------------------------------
 * 拍一张
 * ------------------------------------------------------------------------ */

/// macOS：先问一次屏幕录制权限，没批准就主动弹系统那个「允许录屏」的框。
/// 不先问直接拍，macOS 给的是**桌面壁纸**（不含任何窗口），
/// 用户看到一张很正常的截图，会以为功能坏了而不是缺权限。
#[cfg(target_os = "macos")]
fn ensure_screen_permission() -> Result<(), String> {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
        fn CGRequestScreenCaptureAccess() -> bool;
    }
    unsafe {
        if CGPreflightScreenCaptureAccess() {
            return Ok(());
        }
        // 这个调用只在第一次真正弹系统授权框；之后系统直接回 false
        if CGRequestScreenCaptureAccess() {
            return Ok(());
        }
    }
    Err("还没有「屏幕录制」权限：打开 系统设置 → 隐私与安全性 → 屏幕录制，勾选「图片对比」，然后重启本应用再试。".into())
}

/// Windows 没有屏幕录制的 TCC 机制，不需要事先申请权限
#[cfg(target_os = "windows")]
fn ensure_screen_permission() -> Result<(), String> {
    Ok(())
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn ensure_screen_permission() -> Result<(), String> {
    Err("截图目前只支持 macOS 和 Windows".into())
}

/// 只截主显示器。`-x` 不播快门声，`-m` 只拍主屏，`-t png` 明确格式。
/// 输出到临时文件而不是 stdout：`screencapture -` 那种写法在部分系统版本上
/// 会带额外的换行/编码问题，落文件再读最稳
#[cfg(target_os = "macos")]
fn capture_png() -> Result<Vec<u8>, String> {
    let path = std::env::temp_dir().join(format!(
        "imgcmp-shot-{}-{}.png",
        std::process::id(),
        now_ms()
    ));
    let out = std::process::Command::new("/usr/sbin/screencapture")
        .arg("-x")
        .arg("-m")
        .arg("-t")
        .arg("png")
        .arg(&path)
        .output()
        .map_err(|e| format!("调用 screencapture 失败: {e}"))?;
    if !out.status.success() {
        let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let _ = std::fs::remove_file(&path);
        return Err(if msg.is_empty() { "截图失败（screencapture 退出异常）".into() } else { msg });
    }
    read_capture(&path)
}

/// macOS 专用：`screencapture` 把 PNG 写到临时文件，这里读出来、清临时文件、
/// 验 PNG 头。Windows 是进程内 GDI 出字节，用不上这个
#[cfg(target_os = "macos")]
fn read_capture(path: &std::path::Path) -> Result<Vec<u8>, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("读不到截图结果: {e}"))?;
    let _ = std::fs::remove_file(path);
    if bytes.len() < 24 || &bytes[1..4] != b"PNG" {
        return Err("截图没有生成有效的 PNG".into());
    }
    Ok(bytes)
}

/// Windows：用 GDI 在自己进程里直接抓主屏，再编成 PNG。
///
/// 为什么不用 PowerShell（第一版就是那么写的）：那要多起一个进程，冷启动 1~3 秒，
/// 用户点完「立即截一张」后长时间没反应，看着就像功能坏了；PowerShell 还可能被
/// 组策略禁掉。GDI 这条路是纯进程内的，几十毫秒出图。
///
/// `CAPTUREBLT`：把分层窗口（半透明覆盖层之类）也拍进来，不然某些窗口会缺。
/// `biHeight = -h`：负数表示自上而下存，省掉一次整幅翻转。
#[cfg(target_os = "windows")]
fn capture_png() -> Result<Vec<u8>, String> {
    use windows::Win32::UI::HiDpi::{
        SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    };
    use windows::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC,
        GetDeviceCaps, GetDIBits, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
        CAPTUREBLT, DIB_RGB_COLORS, HORZRES, SRCCOPY, VERTRES,
    };

    unsafe {
        // 先确保进程按「每显示器 DPI 感知」跑：否则在 125%/150% 缩放下
        // GetDeviceCaps 给的是虚拟化后的逻辑分辨率，截出来既糊又缺一块。
        // 已经设过会返回 Err，忽略即可
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);

        // None = 整个主屏
        let screen = GetDC(None);
        if screen.is_invalid() {
            return Err("拿不到屏幕 DC".into());
        }
        let w = GetDeviceCaps(Some(screen), HORZRES);
        let h = GetDeviceCaps(Some(screen), VERTRES);
        if w <= 0 || h <= 0 {
            ReleaseDC(None, screen);
            return Err("读不到主屏尺寸".into());
        }

        let mem = CreateCompatibleDC(Some(screen));
        let bmp = CreateCompatibleBitmap(screen, w, h);
        if mem.is_invalid() || bmp.is_invalid() {
            if !bmp.is_invalid() {
                let _ = DeleteObject(bmp.into());
            }
            if !mem.is_invalid() {
                let _ = DeleteDC(mem);
            }
            ReleaseDC(None, screen);
            return Err("创建兼容位图失败".into());
        }
        let old = SelectObject(mem, bmp.into());

        let blt = BitBlt(mem, 0, 0, w, h, Some(screen), 0, 0, SRCCOPY | CAPTUREBLT);

        let mut rgba = vec![0u8; (w as usize) * (h as usize) * 4];
        let mut bi = BITMAPINFO::default();
        bi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        bi.bmiHeader.biWidth = w;
        bi.bmiHeader.biHeight = -h;
        bi.bmiHeader.biPlanes = 1;
        bi.bmiHeader.biBitCount = 32;
        bi.bmiHeader.biCompression = BI_RGB.0;

        // GetDIBits 要求位图**没有**被选进 DC（MSDN 明确写了），
        // 所以先把原来的位图还回去，再取像素。顺序反了在某些环境下会拿到全 0
        SelectObject(mem, old);

        let lines = if blt.is_ok() {
            GetDIBits(
                mem,
                bmp,
                0,
                h as u32,
                Some(rgba.as_mut_ptr() as *mut _),
                &mut bi,
                DIB_RGB_COLORS,
            )
        } else {
            0
        };

        let _ = DeleteObject(bmp.into());
        let _ = DeleteDC(mem);
        ReleaseDC(None, screen);

        if lines == 0 {
            return Err("抓屏失败（BitBlt / GetDIBits 没拿到像素）".into());
        }

        // GDI 给的是 BGRA，PNG 要 RGBA；alpha 统一拉满（桌面截图没有真正的透明）
        for px in rgba.chunks_exact_mut(4) {
            px.swap(0, 2);
            px[3] = 255;
        }

        let mut out = Vec::new();
        {
            let mut enc = png::Encoder::new(&mut out, w as u32, h as u32);
            enc.set_color(png::ColorType::Rgba);
            enc.set_depth(png::BitDepth::Eight);
            let mut writer = enc
                .write_header()
                .map_err(|e| format!("PNG 编码失败: {e}"))?;
            writer
                .write_image_data(&rgba)
                .map_err(|e| format!("PNG 写入失败: {e}"))?;
        }
        Ok(out)
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn capture_png() -> Result<Vec<u8>, String> {
    Err("截图目前只支持 macOS 和 Windows".into())
}

/// 从 PNG 头里取宽高（IHDR 固定在第 16..24 字节，大端 u32）。
/// 不引解码库就是为了这一行；取不到就当作截图失败，不要瞎猜一个尺寸
fn png_size(b: &[u8]) -> Option<(u32, u32)> {
    if b.len() < 24 || &b[12..16] != b"IHDR" {
        return None;
    }
    let w = u32::from_be_bytes(b[16..20].try_into().ok()?);
    let h = u32::from_be_bytes(b[20..24].try_into().ok()?);
    (w > 0 && h > 0).then_some((w, h))
}

/// macOS 临时文件命名用（Windows 走 GDI，不落临时文件）
#[cfg(target_os = "macos")]
fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/* --------------------------------------------------------------------------
 * 覆盖窗
 * ------------------------------------------------------------------------ */

/// macOS：把覆盖窗抬到菜单栏之上。`always_on_top` 只到 floating level，
/// 菜单栏还是压在它上面，用户框不到顶部那一条。101 = NSPopUpMenuWindowLevel
#[cfg(target_os = "macos")]
unsafe fn raise_above_menubar(win: &tauri::WebviewWindow) {
    use objc2::msg_send;
    if let Ok(ns) = win.ns_window() {
        let ns: *mut objc2::runtime::AnyObject = ns.cast();
        let _: () = msg_send![ns, setLevel: 101isize];
    }
}

/// 拍一张并把覆盖窗铺到主屏上。窗口已经开着就只重拍 + 提到前面
pub fn open_overlay(app: &tauri::AppHandle) -> Result<(), String> {
    ensure_screen_permission()?;

    // 覆盖窗还开着（连按快捷键）：先把它藏掉再拍，否则拍到的是上一轮的遮罩与选框，
    // 表现是「第二次截图看到的是第一次的画面」。hide 是异步交给窗口服务器的，
    // 立刻拍会拍到还没消失的那一帧，所以这里等一小会儿（60ms 肉眼无感）
    let existing = app.get_webview_window(OVERLAY_LABEL);
    if let Some(w) = &existing {
        let _ = w.hide();
        std::thread::sleep(std::time::Duration::from_millis(60));
    }

    let png = capture_png()?;
    let (width, height) = png_size(&png).ok_or_else(|| "读不出截图尺寸".to_string())?;
    let monitor = app
        .primary_monitor()
        .map_err(|e| format!("取显示器信息失败: {e}"))?
        .ok_or_else(|| "找不到显示器".to_string())?;
    let scale = monitor.scale_factor();

    if let Some(buf) = app.try_state::<ShotBuffer>() {
        *buf.0.lock().expect("ShotBuffer 锁中毒") = Some(Shot { png, width, height, scale });
    }

    if let Some(win) = existing {
        let _ = win.show();
        let _ = win.set_focus();
        let _ = win.emit("shot:reload", ());
        return Ok(());
    }

    let size = monitor.size();
    let pos = monitor.position();
    let s = scale.max(0.5); // 0 会让窗口尺寸变成 NaN
    let win = WebviewWindowBuilder::new(app, OVERLAY_LABEL, WebviewUrl::App("shot.html".into()))
        .title("截图")
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .focused(true)
        .position(pos.x as f64 / s, pos.y as f64 / s)
        .inner_size(size.width as f64 / s, size.height as f64 / s)
        .build()
        .map_err(|e| format!("打开截图窗口失败: {e}"))?;
    #[cfg(target_os = "macos")]
    unsafe {
        raise_above_menubar(&win);
    }
    let _ = win.set_focus();
    Ok(())
}

/// 快捷键按下时的统一入口：失败不静默，把原因发到主窗状态栏
fn trigger(app: &tauri::AppHandle) {
    if let Err(err) = open_overlay(app) {
        eprintln!("[shot] 截图失败: {err}");
        let _ = app.emit("shot:error", err);
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.show();
            let _ = w.set_focus();
        }
    }
}

/* --------------------------------------------------------------------------
 * 命令
 * ------------------------------------------------------------------------ */

/// 取刚拍的那一张。覆盖窗加载完就来拿一次
#[tauri::command]
pub fn shot_take(buf: State<'_, ShotBuffer>) -> Result<ShotData, String> {
    let guard = buf.0.lock().map_err(|_| "截图缓存锁异常".to_string())?;
    let s = guard.as_ref().ok_or_else(|| "还没有截图，先按一次快捷键".to_string())?;
    Ok(ShotData {
        data_url: format!("data:image/png;base64,{}", STANDARD.encode(&s.png)),
        width: s.width,
        height: s.height,
        scale: s.scale,
    })
}

/// 把「必须在 UI 主线程做的事」丢回主线程，并等它做完。
///
/// 为什么非要有这个：Windows 上同步命令本身就运行在主线程，如果在命令里直接
/// `WebviewWindowBuilder::build()`，建窗要等主线程处理 WebView2 的消息 ——
/// 而主线程正被这条命令占着，于是**永远等下去**（用户看到的就是按钮一直停在
/// 「截图中…」）。macOS 上 Tao 允许直接建窗，所以这个坑只在 Windows 暴露。
///
/// 带超时：主线程真卡住时宁可报错，也不能让按钮永远不回来。
fn on_main<T, F>(app: &tauri::AppHandle, f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    app.run_on_main_thread(move || {
        let _ = tx.send(f());
    })
    .map_err(|e| format!("切到主线程失败: {e}"))?;
    rx.recv_timeout(std::time::Duration::from_secs(10))
        .map_err(|_| "主线程 10 秒没有响应，这次截图已中止".to_string())
}

/// 手动入口（设置页 / 工具栏那枚按钮）。和快捷键走同一条路，
/// 但必须 async + 回主线程 —— 见 on_main 的说明
#[tauri::command]
pub async fn shot_begin(app: tauri::AppHandle) -> Result<(), String> {
    let a = app.clone();
    on_main(&app, move || open_overlay(&a))?
}

#[tauri::command]
pub fn shot_close(app: tauri::AppHandle) {
    let a = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(w) = a.get_webview_window(OVERLAY_LABEL) {
            let _ = w.close();
        }
    });
}

/// 临时藏起覆盖窗，但不销毁 —— 给「另存为」对话框让路。
///
/// 覆盖窗是置顶 + 全屏的，Windows 上原生保存对话框会被它整个压在下面：
/// 用户点了「保存」却只看到截图界面还在，以为按钮没反应。藏起来而不是关掉，
/// 是因为用户可能在对话框里点「取消」，那时还得把框选与标注原样还给他。
#[tauri::command]
pub fn shot_hide(app: tauri::AppHandle) {
    let a = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(w) = a.get_webview_window(OVERLAY_LABEL) {
            let _ = w.hide();
        }
    });
}

#[tauri::command]
pub fn shot_show(app: tauri::AppHandle) {
    let a = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(w) = a.get_webview_window(OVERLAY_LABEL) {
            let _ = w.show();
            let _ = w.set_focus();
            // 让 WebView 重新拿到键盘焦点，否则从原生对话框回来后 Esc 可能失灵
            let _ = w.eval(
                "document.body.tabIndex = -1; document.body.focus && document.body.focus();",
            );
        }
    });
}

/// data URL → 原始字节。只认 image/png：前端 canvas 固定导出 PNG，
/// 别的格式进来一律当脏数据拒掉，不猜
fn decode_data_url(url: &str) -> Result<Vec<u8>, String> {
    let rest = url
        .strip_prefix("data:image/png;base64,")
        .ok_or_else(|| "只接受 PNG 格式的截图".to_string())?;
    STANDARD.decode(rest.trim()).map_err(|e| format!("截图数据解码失败: {e}"))
}

/// 文件名里那一刻：`截图 2026-12-02 09-35-12.png`。
/// 用本地时间而不是时间戳，是为了在访达里一眼认得出是哪张
fn shot_name() -> String {
    let now = chrono::Local::now();
    format!("截图 {}.png", now.format("%Y-%m-%d %H-%M-%S"))
}

/// 把框选结果落到 pastebox（跟粘贴进来的位图同一个目录，存储统计已经认得这里）
fn store_png(store: &crate::store::Store, png: &[u8]) -> Result<PathBuf, String> {
    let dir = store.pastebox_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建截图暂存目录失败: {e}"))?;
    let clean = crate::net::server::sanitize_component(&shot_name());
    let dest = crate::net::server::unique_dest(&dir, &clean);
    std::fs::write(&dest, png).map_err(|e| format!("写入 {} 失败: {e}", dest.display()))?;
    Ok(dest)
}

/// 存一张截图并返回路径。复制 / 保存 / 发聊天 / 钉桌面都先经过这里，
/// 后面三个动作再拿这个路径去走已有命令（`copy_as_file` / `save_path_as` / `send_paths`）
#[tauri::command]
pub async fn shot_store(
    store: State<'_, Arc<crate::store::Store>>,
    data_url: String,
) -> Result<String, String> {
    let png = decode_data_url(&data_url)?;
    let store = store.inner().clone();
    let path = tauri::async_runtime::spawn_blocking(move || store_png(&store, &png))
        .await
        .map_err(|e| format!("保存截图任务被中断: {e}"))??;
    Ok(path.to_string_lossy().to_string())
}

/// 钉在桌面：开一个无边框、始终置顶的小窗，位置与大小就取框选那块。
/// `x/y/w/h` 都是**逻辑像素**（前端选区坐标本身就是 CSS 像素），
/// 覆盖窗就铺在主屏原点，所以不用再加显示器偏移
#[tauri::command]
pub async fn shot_pin(
    app: tauri::AppHandle,
    path: String,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
) -> Result<(), String> {
    if !PathBuf::from(&path).is_file() {
        return Err(format!("找不到要钉住的图片: {path}"));
    }
    let a = app.clone();
    on_main(&app, move || create_pin_window(&a, path, x, y, w, h))?
}

/// 真正建钉图窗的部分。单独拎出来是因为它必须整段跑在主线程上（见 on_main）
fn create_pin_window(
    app: &tauri::AppHandle,
    path: String,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
) -> Result<(), String> {
    // 用 owned handle 交给 builder：传 &AppHandle 会把泛型推成 &AppHandle，
    // 而 WebviewWindowBuilder::new 要求 M: Manager
    let handle = app.clone();
    let app = &handle;
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed) + 1;
    let label = format!("{PIN_PREFIX}{n}");
    let offset = app
        .primary_monitor()
        .ok()
        .flatten()
        .map(|m| {
            let s = m.scale_factor().max(0.5);
            (m.position().x as f64 / s, m.position().y as f64 / s)
        })
        .unwrap_or((0.0, 0.0));
    if let Some(map) = app.try_state::<PinPaths>() {
        map.0
            .lock()
            .expect("PinPaths 锁中毒")
            .insert(label.clone(), path.clone());
    }
    let win = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("pin.html".into()))
        .title("钉图")
        .decorations(false)
        .transparent(true)
        .shadow(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(true)
        // 太小的窗连右上角的关闭都点不到；太大会把整屏糊住
        .inner_size(w.clamp(60.0, 4000.0), h.clamp(40.0, 4000.0))
        // 前端给的是「覆盖窗里的坐标」，也就是主屏内部坐标；主屏原点不一定是 (0,0)
        // （副屏摆在左边时主屏 x 就是负的），所以要加回显示器自己的位置
        .position(offset.0 + x, offset.1 + y)
        .build()
        .map_err(|e| format!("打开钉图窗口失败: {e}"))?;
    let _ = win.set_focus();
    Ok(())
}

/// 钉图窗自己关自己。用命令而不是前端的 `window.close()`：动态建的窗口
/// 要额外给 capacity 里加 allow-close，一条命令就把事办了
#[tauri::command]
pub fn pin_close(app: tauri::AppHandle, label: String) {
    let a = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(w) = a.get_webview_window(&label) {
            let _ = w.close();
        }
    });
}

/// 右下角把手拖动时改窗口大小。尺寸用**逻辑像素**（前端 innerWidth 就是它），
/// 这里再兜一次下限：太小了连关闭按钮都点不到
#[tauri::command]
pub fn pin_resize(app: tauri::AppHandle, label: String, w: f64, h: f64) -> Result<(), String> {
    // 拖动把手时每帧都会调一次，所以只投递不等结果；窗口没了就安静忽略
    let a = app.clone();
    app.run_on_main_thread(move || {
        if let Some(win) = a.get_webview_window(&label) {
            let _ = win.set_size(tauri::LogicalSize::new(w.max(60.0), h.max(40.0)));
        }
    })
    .map_err(|e| format!("调整钉图大小失败: {e}"))
}

/// 钉图窗加载完来问自己该显示哪张图。命令式取而不是 URL 传参：
/// 见 PinPaths 上面的说明
#[tauri::command]
pub fn pin_src(paths: State<'_, PinPaths>, label: String) -> Result<String, String> {
    let map = paths.0.lock().map_err(|_| "钉图路径表锁异常".to_string())?;
    map.get(&label)
        .cloned()
        .ok_or_else(|| format!("这个钉图窗口（{label}）没有记录图片路径"))
}

/// 发到当前聊天：覆盖窗自己不知道「当前会话」是哪一个，所以把路径广播给主窗，
/// 由 `view-transfer.js` 按它手上的 state.cur 决定发给谁（没有会话就先摆进待发送区）
#[tauri::command]
pub fn shot_to_chat(app: tauri::AppHandle, path: String) -> Result<(), String> {
    if !PathBuf::from(&path).is_file() {
        return Err(format!("找不到要发送的截图: {path}"));
    }
    // 显示主窗、发事件、关掉覆盖窗，三件事都要在主线程做
    let a = app.clone();
    app.run_on_main_thread(move || {
        if let Some(w) = a.get_webview_window("main") {
            let _ = w.show();
            let _ = w.unminimize();
            let _ = w.set_focus();
        }
        let _ = a.emit("shot:to-chat", path);
        if let Some(w) = a.get_webview_window(OVERLAY_LABEL) {
            let _ = w.close();
        }
    })
    .map_err(|e| format!("切换窗口失败: {e}"))
}

/* --------------------------------------------------------------------------
 * 全局快捷键
 * ------------------------------------------------------------------------ */

/// 注册（或换一个）快捷键。先试注册再落盘：注册失败时磁盘上还是旧的那个可用键，
/// 不会出现「设置里显示 ⌘⇧B、实际按了没反应」
pub fn register(app: &tauri::AppHandle, accel: &str) -> Result<(), String> {
    let sc: Shortcut = accel
        .parse()
        .map_err(|e| format!("快捷键写法无效（{accel}）: {e}"))?;
    let gs = app.global_shortcut();
    // 只有一个全局键，整组重来最干净；单独 unregister 旧键还要记住它是什么
    gs.unregister_all().map_err(|e| format!("注销旧快捷键失败: {e}"))?;
    gs.register(sc)
        .map_err(|e| format!("注册 {accel} 失败（可能被别的程序占用了）: {e}"))
}

#[tauri::command]
pub fn set_shot_hotkey(
    app: tauri::AppHandle,
    store: State<'_, Arc<crate::store::Store>>,
    accel: String,
) -> Result<String, String> {
    let accel = accel.trim().to_string();
    if accel.is_empty() {
        return Err("快捷键不能为空".into());
    }
    let old = store.load_prefs().shot_hotkey;
    if let Err(err) = register(&app, &accel) {
        // register 一上来就 unregister_all，这时候旧键也没了。
        // 不补回去的话，用户只是改了一个被占用的组合，截图功能就整条消失
        let _ = register(&app, &old);
        return Err(err);
    }
    let mut p = store.load_prefs();
    p.shot_hotkey = accel.clone();
    store.save_prefs(&p)?;
    Ok(accel)
}

/// 启动时接上插件与出厂键。插件必须在 build 之前注册，handler 只认「按下」这一半，
/// 松开也触发的话一按会截两张。
///
/// handler 是从系统热键事件那条线回调进来的（不保证是 UI 主线程），而开窗、
/// 取显示器信息都必须在主线程做，所以统一扔回主线程再干
pub fn plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri_plugin_global_shortcut::Builder::new()
        .with_handler(|app, _shortcut, event| {
            if event.state() == ShortcutState::Pressed {
                let app = app.clone();
                let for_task = app.clone();
                let _ = app.run_on_main_thread(move || trigger(&for_task));
            }
        })
        .build()
}

/// setup 里调：读盘上的快捷键并注册。存的值坏了就退回出厂键再注册一次，
/// 两次都失败只打日志 —— 截图用不了不该拦住整个应用启动
pub fn init(app: &tauri::AppHandle) {
    let hotkey = app
        .try_state::<Arc<crate::store::Store>>()
        .map(|s| s.load_prefs().shot_hotkey)
        .unwrap_or_else(|| DEFAULT_HOTKEY.to_string());
    let hotkey = if hotkey.trim().is_empty() { DEFAULT_HOTKEY.to_string() } else { hotkey };
    if let Err(err) = register(app, &hotkey) {
        eprintln!("[shot] 注册快捷键 {hotkey} 失败: {err}");
        if hotkey != DEFAULT_HOTKEY {
            if let Err(err2) = register(app, DEFAULT_HOTKEY) {
                eprintln!("[shot] 出厂快捷键也注册不上: {err2}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn png_头里能读出宽高() {
        // 最小合法 PNGS 头：8 字节签名 + IHDR 长度/类型 + 宽高
        let mut b = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
        b.extend_from_slice(&13u32.to_be_bytes());
        b.extend_from_slice(b"IHDR");
        b.extend_from_slice(&1920u32.to_be_bytes());
        b.extend_from_slice(&1080u32.to_be_bytes());
        assert_eq!(png_size(&b), Some((1920, 1080)));
        // 不是 PNG / 太短 / 尺寸为 0 都不猜
        assert_eq!(png_size(b"not a png at all, sorry"), None);
        assert_eq!(png_size(&b[..20]), None);
        let mut zero = b.clone();
        zero[16..20].copy_from_slice(&0u32.to_be_bytes());
        assert_eq!(png_size(&zero), None);
    }

    #[test]
    fn data_url_只认_png() {
        let ok = format!("data:image/png;base64,{}", STANDARD.encode(b"\x89PNG"));
        assert_eq!(decode_data_url(&ok).unwrap(), b"\x89PNG");
        assert!(decode_data_url("data:image/jpeg;base64,AAAA").is_err());
        assert!(decode_data_url("随便一段话").is_err());
    }

    #[test]
    fn 截图文件名带本地时间且是_png() {
        let n = shot_name();
        assert!(n.starts_with("截图 "), "实际：{n}");
        assert!(n.ends_with(".png"), "实际：{n}");
        // 2026-12-02 09-35-12 —— 19 个字符，冒号要换成横杠，Windows 文件名不认冒号
        assert!(!n.contains(':'), "文件名里不能有冒号：{n}");
    }
}
