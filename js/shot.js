/* 从 shot.html 拆出来的：CSP 是 script-src 'self'，内联脚本会被整段拦掉 */
/* 覆盖窗：取图 → 框选 → 标注（画笔 / 箭头 / 矩形）→ 裁剪 → 四种去向。
   这里刻意不 import api.js：那个模块带主界面的视图路由与拖拽注册，
   在截图窗里全是不相干的东西，还会因为缺少 DOM 抛错。 */
const TAURI = window.__TAURI__;
const invoke = (cmd, args) => {
  if (!TAURI) throw new Error("非 Tauri 环境");
  return TAURI.core.invoke(cmd, args || {});
};

const $ = (id) => document.getElementById(id);
const img = $("shot");
const hint = $("hint");
const sel = $("sel");
const sizeTag = $("size");
const bar = $("bar");
const toastEl = $("toast");
const anno = $("anno");
const actx = anno.getContext("2d");

const MIN_SIDE = 4; // 小于这个尺寸当作误点，不进选区
const DEFAULT_COLOR = "#ff3b30";
const STROKE_WIDTH = 3; // 逻辑像素；Retina 上会按比例放大成 6 物理像素，正好

/** 当前选区（CSS 像素，相对窗口左上角） */
let rect = null;
let dragging = null; // 正在框选：{ x0, y0 }
let moving = null;   // 正在拖动已有选区：{ x0, y0, r0 }
let busy = false;

/** 标注：每条一笔，撤销就是 pop。坐标全是「选区内部」的 CSS 像素，
    导出时再乘 ratios() 放大到原图像素 */
let strokes = [];
let drawing = null;
let tool = null;          // null / "pen" / "arrow" / "rect"
let color = DEFAULT_COLOR;

function showToast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add("on");
}

function clearToast() {
  toastEl.classList.remove("on");
}

/** 原图像素 / CSS 像素 的比值。用 naturalWidth 而不是 Rust 给的 scale：
   窗口被系统缩放、或者截图与窗口尺寸对不上时，只有这个比值是准的 */
function ratios() {
  const r = img.getBoundingClientRect();
  return {
    sx: img.naturalWidth ? img.naturalWidth / r.width : 1,
    sy: img.naturalHeight ? img.naturalHeight / r.height : 1,
  };
}

function normalize(a, b) {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    w: Math.abs(a.x - b.x),
    h: Math.abs(a.y - b.y),
  };
}

/* --------------------------------------------------------------------------
 * 标注画布
 *
 * 画布的**像素尺寸等于选区的原图像素**（内部放大），CSS 尺寸等于选区逻辑尺寸。
 * 这样：屏幕上看到一笔 3px 粗，导出到 2x 截图里就是 6px —— 视觉重量一致，
 * 也不会因为按逻辑像素画、导出时再放大而糊。
 * ------------------------------------------------------------------------ */

function clampPt(p) {
  return {
    x: Math.min(Math.max(0, p.x), Math.max(0, rect ? rect.w : 0)),
    y: Math.min(Math.max(0, p.y), Math.max(0, rect ? rect.h : 0)),
  };
}

/** 鼠标位置 → 选区内部坐标 */
function localPt(ev) {
  return clampPt({ x: ev.clientX - rect.x, y: ev.clientY - rect.y });
}

function syncAnno() {
  if (!rect) {
    anno.classList.remove("on");
    return;
  }
  const { sx, sy } = ratios();
  const w = Math.max(1, Math.round(rect.w * sx));
  const h = Math.max(1, Math.round(rect.h * sy));
  // 只在尺寸真变了才改：改 width/height 会清空画布，每帧都改等于每帧擦掉
  if (anno.width !== w || anno.height !== h) {
    anno.width = w;
    anno.height = h;
  }
  anno.style.left = rect.x + "px";
  anno.style.top = rect.y + "px";
  anno.style.width = rect.w + "px";
  anno.style.height = rect.h + "px";
  anno.classList.add("on");
  redraw();
}

function drawArrow(a, b, width) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 2) return;
  const ang = Math.atan2(dy, dx);
  // 头随长度缩，但夹在 10~22 之间：短箭头别变成一个大三角，长箭头也别看不见
  const head = Math.min(22, Math.max(10, len * 0.3));
  const spread = Math.PI / 7;
  actx.lineWidth = width;
  actx.beginPath();
  actx.moveTo(a.x, a.y);
  // 线画到箭头根部稍前一点，别从三角形尖上穿出来
  actx.lineTo(b.x - Math.cos(ang) * head * 0.85, b.y - Math.sin(ang) * head * 0.85);
  actx.stroke();

  actx.beginPath();
  actx.moveTo(b.x, b.y);
  actx.lineTo(b.x - Math.cos(ang - spread) * head, b.y - Math.sin(ang - spread) * head);
  actx.lineTo(b.x - Math.cos(ang + spread) * head, b.y - Math.sin(ang + spread) * head);
  actx.closePath();
  actx.fill();
}

function drawStroke(s) {
  if (!s || !s.points.length) return;
  actx.strokeStyle = s.color;
  actx.fillStyle = s.color;
  actx.lineWidth = s.width;
  actx.lineCap = "round";
  actx.lineJoin = "round";
  const a = s.points[0];
  const b = s.points[s.points.length - 1];

  if (s.type === "pen") {
    // 单点也得看得见：点一下就该留下一个圆点
    if (s.points.length === 1) {
      actx.beginPath();
      actx.arc(a.x, a.y, s.width / 2, 0, Math.PI * 2);
      actx.fill();
      return;
    }
    actx.beginPath();
    s.points.forEach((p, i) => (i ? actx.lineTo(p.x, p.y) : actx.moveTo(p.x, p.y)));
    actx.stroke();
  } else if (s.type === "rect") {
    actx.beginPath();
    actx.rect(a.x, a.y, b.x - a.x, b.y - a.y);
    actx.stroke();
  } else if (s.type === "arrow") {
    drawArrow(a, b, s.width);
  }
}

function redraw() {
  const { sx, sy } = ratios();
  actx.setTransform(1, 0, 0, 1, 0, 0);
  actx.clearRect(0, 0, anno.width, anno.height);
  actx.setTransform(sx, 0, 0, sy, 0, 0);
  for (const s of strokes) drawStroke(s);
  if (drawing) drawStroke(drawing);
  syncUndo();
}

function syncUndo() {
  const btn = $("btn-undo");
  if (btn) btn.disabled = busy || strokes.length === 0;
}

/** 换选区尺寸 = 旧的标注坐标不再有意义，直接清掉。
    只是整块挪位置（尺寸没变）时保留 —— 见 move 那条分支 */
function resetStrokes() {
  strokes = [];
  drawing = null;
  redraw();
}

/** 把选区画到屏幕上；工具条贴在选区下方，下方放不下就翻到上方 */
function paint() {
  if (!rect || rect.w < MIN_SIDE || rect.h < MIN_SIDE) {
    rect = null;
    sel.classList.remove("on");
    sizeTag.classList.remove("on");
    bar.classList.remove("on");
    anno.classList.remove("on");
    hint.style.display = "";
    return;
  }
  hint.style.display = "none";
  sel.classList.add("on");
  sel.style.left = rect.x + "px";
  sel.style.top = rect.y + "px";
  sel.style.width = rect.w + "px";
  sel.style.height = rect.h + "px";

  // 标签写原图像素：用户真正拿到的那张图有多大，跟微信截图的口径一致
  const { sx, sy } = ratios();
  const px = Math.round(rect.w * sx);
  const py = Math.round(rect.h * sy);
  sizeTag.classList.add("on");
  sizeTag.textContent = px + " × " + py;
  const tagTop = rect.y > 26 ? rect.y - 24 : rect.y + 4;
  sizeTag.style.left = rect.x + "px";
  sizeTag.style.top = tagTop + "px";

  syncAnno();

  // 先显示再量宽度，否则第一次定位会按 0 宽算
  bar.classList.add("on");
  const bw = bar.offsetWidth;
  const bh = bar.offsetHeight;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let bx = rect.x + rect.w - bw;
  let by = rect.y + rect.h + 8;
  if (by + bh > vh - 4) by = rect.y > bh + 8 ? rect.y - bh - 8 : vh - bh - 4;
  if (bx < 4) bx = 4;
  if (bx + bw > vw - 4) bx = vw - bw - 4;
  bar.style.left = bx + "px";
  bar.style.top = by + "px";
}

/* ---------- 工具 ---------- */

function selectTool(next) {
  tool = tool === next ? null : next;
  for (const b of bar.querySelectorAll("button.tool")) {
    b.classList.toggle("is-on", b.dataset.tool === tool);
  }
  // 换了工具就不该有半截没画完的
  drawing = null;
  redraw();
}

function selectColor(next) {
  color = next;
  for (const d of document.querySelectorAll("#colors .dot")) {
    d.classList.toggle("is-on", d.dataset.color === color);
  }
}

/* ---------- 拖框 / 画 ---------- */
window.addEventListener("mousedown", (ev) => {
  if (ev.button !== 0) return;
  // 工具条上的点击不能开始新框选
  if (bar.contains(ev.target)) return;
  clearToast();

  if (rect && ev.target === sel) {
    // 选了笔就在选区里画；没选笔才是「挪这一块」
    if (tool) {
      drawing = {
        type: tool,
        color,
        width: STROKE_WIDTH,
        points: [localPt(ev)],
      };
      redraw();
      return;
    }
    moving = { x0: ev.clientX, y0: ev.clientY, r0: { ...rect } };
    return;
  }

  // 在选区外重新框：尺寸会变，旧标注的坐标不再对得上，一起清掉
  dragging = { x0: ev.clientX, y0: ev.clientY };
  rect = null;
  resetStrokes();
  paint();
});

window.addEventListener("mousemove", (ev) => {
  if (drawing) {
    const p = localPt(ev);
    if (drawing.type === "pen") drawing.points.push(p);
    else drawing.points[1] = p; // 箭头与矩形只认起点、终点
    redraw();
    return;
  }
  if (moving) {
    const dx = ev.clientX - moving.x0;
    const dy = ev.clientY - moving.y0;
    rect = {
      x: Math.min(Math.max(0, moving.r0.x + dx), window.innerWidth - moving.r0.w),
      y: Math.min(Math.max(0, moving.r0.y + dy), window.innerHeight - moving.r0.h),
      w: moving.r0.w,
      h: moving.r0.h,
    };
    paint();
    return;
  }
  if (!dragging) return;
  rect = normalize({ x: dragging.x0, y: dragging.y0 }, { x: ev.clientX, y: ev.clientY });
  paint();
});

window.addEventListener("mouseup", (ev) => {
  if (drawing) {
    const p = localPt(ev);
    if (drawing.type === "pen") drawing.points.push(p);
    else drawing.points[1] = p;

    // Shift 锁正方形（矩形）／锁 45°（箭头）：只在松手时收口，
    // 拖动过程中跟随原始轨迹，手感更像画图而不是被强行吸住
    if (ev.shiftKey) {
      const a = drawing.points[0];
      const b = drawing.points[1] || a;
      if (drawing.type === "rect") {
        const side = Math.max(Math.abs(b.x - a.x), Math.abs(b.y - a.y));
        drawing.points[1] = {
          x: a.x + Math.sign(b.x - a.x || 1) * side,
          y: a.y + Math.sign(b.y - a.y || 1) * side,
        };
      } else if (drawing.type === "arrow") {
        const len = Math.hypot(b.x - a.x, b.y - a.y);
        const ang = Math.round(Math.atan2(b.y - a.y, b.x - a.x) / (Math.PI / 4)) * (Math.PI / 4);
        drawing.points[1] = { x: a.x + Math.cos(ang) * len, y: a.y + Math.sin(ang) * len };
      }
    }

    // 笔画至少要有「按下 + 松开」两个点才留：点一下也留个小圆点（微信就这样），
    // 但鼠标只是路过点了一下不该多出一条撤销记录
    const a = drawing.points[0];
    const b = drawing.points[drawing.points.length - 1];
    const far = drawing.type === "pen"
      ? drawing.points.length >= 2
      : Math.hypot(b.x - a.x, b.y - a.y) > 3;
    if (far) strokes.push(drawing);
    drawing = null;
    redraw();
    return;
  }
  if (moving) {
    moving = null;
    return;
  }
  if (!dragging) return;
  // 必须用按下那一刻的起点重算：mousemove 里的 rect 已经是最小化过的，
  // 直接拿它当起点，往左上方向拖出来的框会算成 0 宽
  const from = { x: dragging.x0, y: dragging.y0 };
  dragging = null;
  rect = normalize(from, { x: ev.clientX, y: ev.clientY });
  paint();
});

/* 双击选区 = 复制（微信也是双击完成）。手上有笔时不抢：
   双击会先落两笔点，那时候用户是在画，不是在确认 */
sel.addEventListener("dblclick", () => {
  if (tool) return;
  act("copy");
});

/* ---------- 裁剪 ---------- */
function crop() {
  if (!rect) throw new Error("先框一块区域");
  // naturalWidth 为 0 说明图还没解码完，这时候算比例会得到 1，
  // 裁出来的是一块错位的图（看着像「截歪了」）
  if (!img.naturalWidth || !img.naturalHeight) throw new Error("截图还没加载完，等一秒再试");
  const { sx, sy } = ratios();
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(rect.w * sx));
  canvas.height = Math.max(1, Math.round(rect.h * sy));
  const ctx = canvas.getContext("2d");
  ctx.drawImage(
    img,
    Math.round(rect.x * sx), Math.round(rect.y * sy), canvas.width, canvas.height,
    0, 0, canvas.width, canvas.height
  );
  // 标注层与导出图同尺寸（画布像素就是原图像素），直接 1:1 叠上去
  if (strokes.length && anno.width > 0) {
    ctx.drawImage(anno, 0, 0, canvas.width, canvas.height);
  }
  return canvas.toDataURL("image/png");
}

/* ---------- 四个去向 ---------- */
async function act(kind) {
  if (busy) return;
  if (!rect) {
    showToast("先拖动鼠标框一块区域");
    return;
  }
  busy = true;
  setButtons(false);
  try {
    const dataUrl = crop();
    const path = await invoke("shot_store", { dataUrl });
    if (kind === "copy") {
      await invoke("copy_as_file", { paths: [path] });
      await done("已复制到剪贴板");
    } else if (kind === "save") {
      // 覆盖窗置顶全屏，Windows 的原生「另存为」会被它压在下面 ——
      // 用户看到的就是「点了保存，还在截图界面」。先藏起来给对话框让路。
      await invoke("shot_hide").catch(() => {});
      let saved = null;
      try {
        saved = await invoke("save_path_as", { src: path });
      } finally {
        // 用户在对话框里点了取消 / 或对话框出错：把框选与标注原样还给他
        if (!saved) await invoke("shot_show").catch(() => {});
      }
      if (!saved) {
        busy = false;
        setButtons(true);
        return;
      }
      await done("已保存到 " + saved);
    } else if (kind === "chat") {
      await invoke("shot_to_chat", { path });
      return; // 那个命令自己会关窗
    } else if (kind === "pin") {
      await invoke("shot_pin", {
        path,
        x: rect.x,
        y: rect.y,
        w: Math.max(rect.w, 60),
        h: Math.max(rect.h, 40),
      });
      await done("已钉在桌面");
    }
  } catch (err) {
    console.error("[shot]", kind, err);
    // 窗口可能正为对话框让路而藏着；不露回来就成了「界面消失又退不掉」
    await invoke("shot_show").catch(() => {});
    showToast(errText(err));
    busy = false;
    setButtons(true);
  }
}

function errText(err) {
  if (typeof err === "string") return err;
  return err?.message || String(err);
}

function setButtons(on) {
  for (const b of bar.querySelectorAll("button")) b.disabled = !on;
  // 撤销还得看有没有可撤的，不能被这一步顺手点亮
  syncUndo();
}

/** 先告诉主窗一声（状态栏 / toast 用），再关自己 */
async function done(text) {
  try {
    if (TAURI?.event) await TAURI.event.emit("shot:done", text);
  } catch (err) {
    console.warn("[shot] 通知主窗失败（不影响截图本身）:", err);
  }
  await invoke("shot_close");
}

/* ---------- 键盘 ---------- */
window.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape") {
    ev.preventDefault();
    // 一次就退。之前做成「放笔 → 收选区 → 退出」三级，
    // Windows 上反馈是按了 Esc 出不来 —— 微信截图也是一下就走，跟它对齐
    invoke("shot_close").catch(() => {});
    return;
  }
  if (ev.key === "Enter") {
    ev.preventDefault();
    if (ev.metaKey || ev.ctrlKey) act("chat");
    else act("copy");
    return;
  }
  const k = ev.key.toLowerCase();
  if ((ev.metaKey || ev.ctrlKey) && k === "z") {
    ev.preventDefault();
    undo();
    return;
  }
  if ((ev.metaKey || ev.ctrlKey) && k === "s") {
    ev.preventDefault();
    act("save");
    return;
  }
  if ((ev.metaKey || ev.ctrlKey) && k === "d") {
    ev.preventDefault();
    act("pin");
    return;
  }
  // 单键切工具（没有输入框，不怕抢键）
  if (!ev.metaKey && !ev.ctrlKey && !ev.altKey) {
    if (k === "p") selectTool("pen");
    else if (k === "a") selectTool("arrow");
    else if (k === "r") selectTool("rect");
  }
});

function undo() {
  if (!strokes.length) return;
  strokes.pop();
  redraw();
}

/* ---------- 取图 ---------- */
async function load() {
  // 无边框覆盖窗在 Windows 上不保证 WebView 自动拿到键盘焦点，
  // 没焦点时 Esc / Enter 一个都收不到（表现就是「按键没反应」）
  try {
    document.body.tabIndex = -1;
    document.body.focus?.();
  } catch (_) {}
  clearToast();
  rect = null;
  dragging = null;
  moving = null;
  busy = false;
  strokes = [];
  drawing = null;
  selectTool(null);
  selectColor(color);
  setButtons(true);
  paint();
  try {
    if (!TAURI) {
      // 浏览器里直接打开 shot.html 时的假图：只用来调框选交互，不进真实截图链路
      img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1000">' +
        '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">' +
        '<stop offset="0" stop-color="#243447"/><stop offset="1" stop-color="#12202e"/></linearGradient></defs>' +
        '<rect width="1600" height="1000" fill="url(#g)"/>' +
        '<text x="60" y="120" fill="#7fb0ff" font-size="48" font-family="sans-serif">浏览器预览模式（没有真实截图）</text>' +
        '</svg>'
      );
      return;
    }
    const shot = await invoke("shot_take");
    img.src = shot.data_url;
  } catch (err) {
    showToast(errText(err));
  }
}

img.addEventListener("load", paint);
window.addEventListener("resize", paint);

if (TAURI?.event) {
  // 快捷键连按时不重开窗，只重拍一张
  TAURI.event.listen("shot:reload", () => load()).catch(() => {});
}

for (const b of bar.querySelectorAll("button.tool")) {
  b.addEventListener("click", () => selectTool(b.dataset.tool));
}
for (const d of document.querySelectorAll("#colors .dot")) {
  d.addEventListener("click", () => {
    selectColor(d.dataset.color);
    // 点颜色就是想立刻用，手上没笔时顺手把画笔拿起来
    if (!tool) selectTool("pen");
  });
}

$("btn-undo").addEventListener("click", undo);
$("btn-copy").addEventListener("click", () => act("copy"));
$("btn-save").addEventListener("click", () => act("save"));
$("btn-chat").addEventListener("click", () => act("chat"));
$("btn-pin").addEventListener("click", () => act("pin"));
$("btn-cancel").addEventListener("click", () => invoke("shot_close").catch(() => {}));

/* 一次性自检：把这一页的版本与颜色点的真实计算样式写进 /tmp/image-compare-debug.log。
   排查「颜色点不显示」时靠它区分「页面没更新」还是「样式真没生效」，不用再猜 */
(function selfCheck() {
  const VER = "anno-v3";
  try {
    const dots = [...document.querySelectorAll("#colors .dot")];
    const one = dots[0];
    const cs = one ? getComputedStyle(one) : null;
    const r = one ? one.getBoundingClientRect() : { width: 0, height: 0 };
    const info = {
      ver: VER,
      dots: dots.length,
      bg: cs ? cs.backgroundColor : "none",
      w: Math.round(r.width),
      h: Math.round(r.height),
      display: cs ? cs.display : "none",
    };
    invoke("debug_log", { msg: "[shot] selfcheck " + JSON.stringify(info) }).catch(() => {});
  } catch (_) {
    // 浏览器预览模式没有后端，自检失败就静默 —— 别在 catch 里再调一次 invoke，
    // 那会二次抛错，把整份脚本的后续绑定都打断
  }
})();

load();
