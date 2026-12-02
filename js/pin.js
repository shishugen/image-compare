/* 从 pin.html 拆出来的：CSP 是 script-src 'self'，内联脚本会被整段拦掉 */
const TAURI = window.__TAURI__;
const invoke = (cmd, args) => TAURI.core.invoke(cmd, args || {});
const win = TAURI?.window?.getCurrentWindow?.() || null;
// label 是窗口自己的身份：动态建窗时没法在页面里写死，只能问运行时
const label =
  win?.label ||
  window.__TAURI_INTERNALS__?.metadata?.currentWindow?.label ||
  "";

const pic = document.getElementById("pic");
const grip = document.getElementById("grip");
const errBox = document.getElementById("err");

/** 路径由 Rust 侧按窗口 label 记着，这里现取 —— 不用 URL query：
    那串 `?src=` 会被 WebviewUrl::App 编码掉，钉图窗就成了一张空白 */
let path = "";

function showErr(msg) {
  errBox.textContent = msg;
  errBox.style.display = "flex";
}

async function load() {
  if (!TAURI) {
    pic.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="300"><rect width="480" height="300" fill="#22303f"/>' +
      '<text x="30" y="150" fill="#7fb0ff" font-size="22" font-family="sans-serif">钉图预览</text></svg>'
    );
    return;
  }
  try {
    path = await invoke("pin_src", { label });
  } catch (err) {
    showErr(typeof err === "string" ? err : err?.message || String(err));
    return;
  }
  if (!path) {
    showErr("这张钉图没有图片路径");
    return;
  }
  // 先用 asset 协议（快、不占 IPC），加载失败再退回读字节：
  // 路径里带特殊字符、或者 asset scope 没盖到时，asset 会整张空白
  const toAsset = TAURI?.core?.convertFileSrc;
  if (typeof toAsset === "function") {
    pic.src = toAsset(path);
  } else {
    await fallbackBytes();
  }
}

async function fallbackBytes() {
  try {
    const data = await invoke("read_image", { path });
    pic.src = data.data_url;
  } catch (err) {
    showErr("这张图打不开了：" + (typeof err === "string" ? err : err?.message || err));
  }
}

pic.addEventListener("error", () => {
  // asset 失败只允许退一次，避免来回互相触发
  if (pic.dataset.fallback === "1") {
    showErr("这张图打不开了（文件可能被删或移走了）");
    return;
  }
  pic.dataset.fallback = "1";
  fallbackBytes();
});

/* ---------- 关闭 ---------- */
function closeSelf() {
  // 走自己的命令而不是 win.close()：后者要 capability 里那条 allow-close，
  // 而这里窗口是动态建的，能用一条命令解决就别再加一条权限
  if (TAURI) invoke("pin_close", { label }).catch(() => {});
}

document.getElementById("close").addEventListener("click", closeSelf);
document.getElementById("wrap").addEventListener("dblclick", closeSelf);
window.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape") closeSelf();
});
// 右键也关：钉图是一次性的临时参照物，用完就该消失，不必再给一层菜单
window.addEventListener("contextmenu", (ev) => {
  ev.preventDefault();
  closeSelf();
});

/* ---------- 右下角缩放 ---------- */
let resizing = null;
let raf = null;

grip.addEventListener("mousedown", (ev) => {
  ev.preventDefault();
  ev.stopPropagation();
  // 窗口的 CSS 像素就是逻辑像素，直接拿 innerWidth/Height 记起点，
  // 不必再问一次系统（省一次 IPC，也不用管 retinas 的缩放比）
  resizing = {
    x0: ev.screenX,
    y0: ev.screenY,
    w0: window.innerWidth,
    h0: window.innerHeight,
  };
});

window.addEventListener("mousemove", (ev) => {
  if (!resizing) return;
  const w = Math.max(60, Math.round(resizing.w0 + (ev.screenX - resizing.x0)));
  const h = Math.max(40, Math.round(resizing.h0 + (ev.screenY - resizing.y0)));
  if (raf) return;
  // 跟手但别把 IPC 打爆：一帧发一次足够
  raf = requestAnimationFrame(() => {
    raf = null;
    invoke("pin_resize", { label, w, h }).catch(() => {});
  });
});

window.addEventListener("mouseup", () => {
  resizing = null;
});

// 钉图窗也是无边框窗，键盘焦点不保证自动落到 WebView 上，
// 否则 Esc 关不掉（用户反馈过 Windows 上「按 Esc 退不出来」）
try {
  document.body.tabIndex = -1;
  document.body.focus?.();
} catch (_) {}

load();
