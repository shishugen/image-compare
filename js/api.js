/* ==========================================================================
 * 前后端通信与跨视图共享设施
 *
 * 约定：前端不碰网络。局域网收发全部在 Rust 侧（页面 origin 是 ipc://localhost，
 * 直接 fetch http://192.168.x.x 会被混合内容策略与 CSP 双拦），这里只做
 * invoke 发命令 + listen 收事件的包装，以及三个视图共用的状态栏/提示/拖拽路由。
 * ========================================================================== */

export const isTauriRuntime = typeof window.__TAURI__ !== "undefined";

export const el = (id) => document.getElementById(id);

/**
 * 算“图片”的扩展名。三个视图都用这一份：之前各自写了一份，
 * 三份正则还不一样（transfer 有 svg、compare 有 tiff、favorites 两个都没），
 * 同一张图在三个视图里会被归到不同类。这里是并集。
 */
export const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|avif|svg|tiff?)$/i;

/** 发命令：非 Tauri 环境（纯浏览器里打开 js/index.html 调试）直接抛错，让调用方兜底 */
export async function invoke(cmd, args) {
  if (!isTauriRuntime) throw new Error(`非 Tauri 环境，无法调用 ${cmd}`);
  return window.__TAURI__.core.invoke(cmd, args || {});
}

/** 收事件：handler 内部异常不能让监听器断掉，所以统一吞掉并打日志 */
export function listen(event, handler) {
  if (!isTauriRuntime) return Promise.resolve(() => {});
  return window.__TAURI__.event
    .listen(event, (ev) => {
      try {
        handler(ev.payload, ev);
      } catch (err) {
        console.error(`[event:${event}] 处理失败:`, err);
      }
    })
    .catch((err) => {
      console.warn(`[event:${event}] 监听失败:`, err);
      return () => {};
    });
}

/**
 * 本地文件 → 能直接挂到 <img src> 上的地址（Tauri 的 asset 协议）。
 * 拿不到地址就回 null（纯浏览器里调试、或注入包里没这个函数），调用方得有自己的退路。
 * 这个函数在注入包里挂在 __TAURI__.core 与 __TAURI_INTERNALS__ 两处，都认一下；
 * mac/linux 得到 `asset://localhost/<encodeURIComponent(路径)>`，Windows/Android 是
 * `http://asset.localhost/<...>` —— 两样都要在 CSP 的 img-src 里放行，且 tauri.conf.json
 * 里 assetProtocol 要 enable 并且 scope 要盖到这些路径（三道缺一处就是缩略图整片空白）。
 */
export function assetSrc(path) {
  const w = typeof window === "undefined" ? null : window;
  const fn = w?.__TAURI__?.core?.convertFileSrc || w?.__TAURI_INTERNALS__?.convertFileSrc;
  if (typeof fn !== "function" || !path) return null;
  try {
    return fn(String(path)) || null;
  } catch (err) {
    // 转不出地址不是大事：回到原来的路（走 IPC 读整图），绝不能让侧栏整片空着
    console.warn("[asset] convertFileSrc 失败，退回 read_image:", err?.message || err);
    return null;
  }
}

/**
 * read_image 结果缓存：path -> { data_url, size }，聊天气泡缩略图与放大层共用，一张图只读一次盘。
 * 只按路径缓存、发过之后永远不会主动重读同一个路径，所以这里必须留出失效入口：
 * 同一路径被删掉又存了新内容（同名重发）时，不失效就会拿旧图画新气泡——
 * 对方收的却是磁盘上那份新的，两边不一致
 */
export const imgCache = new Map();

/** 缓存上限：30 张或 128MB，先到哪道就按哪道淘汰。base64 data URL 是 ASCII，
 *  在 JS 里按 UTF-16 算就是每个字符 2 字节，所以长度 ×2 才是真实占内存的量级 */
const IMG_CACHE_MAX_ENTRIES = 30;
const IMG_CACHE_MAX_BYTES = 128 * 1024 * 1024;

function imgCacheBytes() {
  let n = 0;
  for (const v of imgCache.values()) n += (v?.data_url?.length || 0) * 2;
  return n;
}

/** 统一写入口：先删后插 = 命中时自动挪到队尾（LRU）；超上限从队头淘汰。
 *  淘汰只是从 Map 里拿掉，下次再看那张会重新 read_image 放回来 —— 不影响功能，
 *  只是那一张多读一次盘（比一直占着几百 MB 划算） */
export function cacheImgData(path, entry) {
  if (!path || !entry) return;
  imgCache.delete(path);
  imgCache.set(path, entry);
  while (imgCache.size > IMG_CACHE_MAX_ENTRIES || imgCacheBytes() > IMG_CACHE_MAX_BYTES) {
    const oldest = imgCache.keys().next().value;
    if (oldest === undefined) break;
    imgCache.delete(oldest);
  }
}

/** 让这批路径的预览缓存失效：发送前调一句，新气泡才会现读一次盘 */
export function invalidateImgCache(paths) {
  for (const p of paths || []) imgCache.delete(p);
}

/* --------------------------------------------------------------------------
 * 视图切换：body[data-view] 决定哪个视图可见，也决定拖拽落到哪里
 * ------------------------------------------------------------------------ */
export const VIEWS = ["compare", "transfer", "fav", "sort"];
const viewListeners = [];
const dropHandlers = {}; // 视图名 -> (paths) => void
const hoverHandlers = {}; // 视图名 -> (phase) => void，拖拽悬停阶段 enter/over/leave/drop
const openHandlers = {}; // 视图名 -> (paths) => void，供别的视图请求「在对比里打开」

export function currentView() {
  return document.body.dataset.view || "compare";
}

/* --------------------------------------------------------------------------
 * 跨视图投递：对比视图右键「发送到聊天」把一张图交给传输视图，由用户在会话栏里
 * 点一个框决定发给谁（选中即发，与「发给朋友」同一个手感）。
 * 两个视图是两个模块、谁也不 import 谁，所以拿这一小块当传送带。
 * 切走传输视图就当取消 —— 不然下次进来点一个会话，会把上一轮的图莫名发出去。
 * ------------------------------------------------------------------------ */
let pendingSend = null;

export function setPendingSend(path, name) {
  pendingSend = path ? { path, name: name || "" } : null;
}

export function takePendingSend() {
  const p = pendingSend;
  pendingSend = null;
  return p;
}

export function setView(name) {
  if (!VIEWS.includes(name)) {
    console.warn("[view] 未知视图:", name);
    return;
  }
  if (name === currentView()) return;
  if (name !== "transfer") pendingSend = null;
  document.body.dataset.view = name;
  for (const btn of document.querySelectorAll(".nav-btn")) {
    btn.classList.toggle("is-active", btn.dataset.goto === name);
  }
  for (const fn of viewListeners) {
    try {
      fn(name);
    } catch (err) {
      console.error("[view] 切换回调失败:", err);
    }
  }
}

export function onViewChange(fn) {
  viewListeners.push(fn);
}

/** 拖进窗口的文件按当前视图分流：对比视图进图窗，其它视图交给该视图自己的处理 */
export function routeDrop(paths, paneKey) {
  const fn = dropHandlers[currentView()];
  if (!fn) return false;
  fn(paths, paneKey);
  return true;
}

export function registerDropHandler(viewName, fn) {
  dropHandlers[viewName] = fn;
}

/** 拖拽悬停同样按视图分流：传输/收藏视图要靠遮罩提示「松开即发送」 */
export function routeDropHover(phase) {
  const fn = hoverHandlers[currentView()];
  if (!fn) return false;
  try {
    fn(phase);
  } catch (err) {
    console.error("[view] 悬停回调失败:", err);
  }
  return true;
}

export function registerDropHoverHandler(viewName, fn) {
  hoverHandlers[viewName] = fn;
}

/** 跨视图「用图片对比打开这组文件」 */
export function openInCompare(paths) {
  const fn = openHandlers.compare;
  if (!fn) {
    toast("对比视图还没准备好，稍后再试");
    return;
  }
  setView("compare");
  fn(paths);
}

export function registerOpenHandler(viewName, fn) {
  openHandlers[viewName] = fn;
}

/**
 * 记一次「真看过这张图」——三个视图共用的低层口子：对比视图的各个载入入口、侧栏逐张
 * 浏览（点行 / ↑↓ / ←→）、传输与聊天视图点缩略图放大，看过就得记，一条不漏。
 * 存哪、怎么去重、怎么截到 100 条全在 Rust 侧 history.rs，这里只发出去。
 *
 * 故意不碰任何视图状态：侧栏要不要跟着重排是调用方的事（view-compare 拿返回值自己排，
 * 传输视图压根看不见侧栏，只要落盘）。record_view 这个命令全项目只在这一处发出去。
 * 返回整份新历史（调用方直接拿来渲染，不必再读一遍）；失败返回 null。
 */
export function noteViewSeen(path) {
  if (!isTauriRuntime || !path) return Promise.resolve(null);
  return invoke("record_view", { path }).catch((err) => {
    // 记不上历史必须吭一声：静默失败会让人以为「浏览过的都在里面」，回头一翻是空的
    console.error("[history] 记录查看失败:", err);
    setStatus("记录查看失败: " + errText(err));
    return null;
  });
}

/* --------------------------------------------------------------------------
 * 状态栏与提示
 * ------------------------------------------------------------------------ */

/** 常驻提示位：三个视图都看得见，异常兜底也写这里 */
export function setStatus(text) {
  const node = el("st-msg");
  if (node) node.textContent = text || "";
}

let toastTimer = null;

/** 轻量提示，2.6 秒后自动回到空闲文案；错误文案保持更久 */
export function toast(text, kind) {
  setStatus((kind === "error" ? "✗ " : "✓ ") + text);
  const node = el("st-msg");
  if (node) node.classList.toggle("is-error", kind === "error");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    setStatus("");
    if (node) node.classList.remove("is-error");
  }, kind === "error" ? 6000 : 2600);
}

let tipTimer = null;

/** 屏幕正中的一闪式提示：复制成功这类即时反馈用，比状态栏显眼，不挡点击，1.2 秒自动收起 */
export function appTip(text) {
  const node = el("center-tip");
  if (!node || !text) return;
  node.textContent = text;
  node.hidden = false;
  // 先收掉再压上去：连点两次复制时旧的那段 transition 不会把新的吞掉
  node.classList.remove("is-show");
  void node.offsetWidth;
  node.classList.add("is-show");
  clearTimeout(tipTimer);
  tipTimer = setTimeout(() => {
    node.classList.remove("is-show");
    node.hidden = true;
  }, 1200);
}

/* --------------------------------------------------------------------------
 * 跨视图复用的小能力：复制、发送、错误文案
 * ------------------------------------------------------------------------ */

/** Rust 侧的 Err(String) 到前端就是字符串，Exception 才有 message，两种都要兜 */
export function errText(err) {
  return typeof err === "string" ? err : err?.message || String(err);
}

/**
 * 复制成功的一声反馈。声音必须在 Rust 侧播（WKWebView 会拦下无用户手势的 new Audio），
 * 而且走独立的 play_copy_sound 命令 —— 同步命令跑在主 UI 线程，Windows 的
 * MessageBeep 是异步播放，只有那条线程长驻才播得完（跟设置页「试听」同一条路）。
 * 要不要响由 Rust 侧读磁盘上的 copy_sound 开关决定，前端不用缓存状态。
 *
 * 故意不 await：响不响都不该拖住复制；放不出声也只留一行日志，不弹错误打扰用户。
 */
function playCopyFeedback() {
  invoke("play_copy_sound").catch((err) =>
    console.warn("[sound] 复制反馈没响:", errText(err))
  );
}

/**
 * 复制到系统剪贴板，依次退让：
 *   navigator.clipboard（要安全上下文，WKWebView 常直接拒）
 *   → execCommand('copy')（对隐藏 textarea 选中后复制，多数 WebView 可用）
 *   → Rust arboard（前两条都不行才能保底，对应验收标准里的兜底）
 */
export async function copyText(text) {
  if (!text) return false;
  try {
    await navigator.clipboard.writeText(text);
    appTip("已复制到剪贴板");
    playCopyFeedback();
    return true;
  } catch (err) {
    console.warn("[clip] navigator.clipboard 不可用，改用 execCommand:", err);
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch (err) {
    console.warn("[clip] execCommand 失败:", err);
  }
  ta.remove();
  if (ok) {
    appTip("已复制到剪贴板（兜底路径）");
    playCopyFeedback();
    return true;
  }
  try {
    await invoke("copy_text", { text });
    appTip("已复制到剪贴板（Rust 兜底）");
    playCopyFeedback();
    return true;
  } catch (err) {
    console.error("[clip] copy_text 也失败:", err);
    toast(errText(err) || "复制失败，请手动选择文字", "error");
    return false;
  }
}

/**
 * 把网址交给系统默认浏览器打开。
 * 前端不自己 window.open：CSP 不放行外链，而且消息里的网址来自对端，
 * scheme 的把关放在 Rust 侧（只认 http/https），这里先做一遍同样的粗筛，
 * 让纯浏览器调试时不至于抛个看不懂的 IPC 错。
 */
export async function openUrl(raw) {
  const url = String(raw || "").trim();
  if (!/^https?:\/\/\S+$/i.test(url)) {
    toast("只支持 http/https 链接", "error");
    return false;
  }
  try {
    await invoke("open_url", { url });
    return true;
  } catch (err) {
    toast(errText(err) || "打开链接失败", "error");
    return false;
  }
}

/** 把文字交给传输通道：不带 to 参数，后端发给当前会话（不要求先切到传输视图） */
export async function sendTextToPeer(text) {
  if (!text || !text.trim()) {
    toast("这条内容是空的", "error");
    return false;
  }
  try {
    await invoke("send_text", { text });
    toast("已发到当前会话");
    return true;
  } catch (err) {
    toast(errText(err), "error");
    return false;
  }
}

/** 把文件/文件夹交给传输通道（同上，发给当前会话；文件夹由 Rust 侧递归逐文件发送） */
export async function sendPathsToPeer(paths) {
  if (!paths || !paths.length) return false;
  // 发送会按路径重新读盘：缓存里那份预览可能早就不是现在这个文件了，先失效再发
  invalidateImgCache(paths);
  try {
    await invoke("send_paths", { paths });
    toast(`已发送 ${paths.length} 项到当前会话`);
    return true;
  } catch (err) {
    toast(errText(err), "error");
    return false;
  }
}

/**
 * 把本机文件/文件夹写进系统剪贴板，行为跟微信自己的复制一致：
 * 剪贴板里同时有「文件」和「图片位图」两味 —— 粘进微信聊天框 / Word / 邮件正文
 * 就是图片本身，粘进 Finder / 邮件附件区仍是那个文件。
 * 位图那味由后端判：只单项且解得出位图才挂，非图片自动退化成纯文件。
 * 参数可以是单个路径也可以是路径数组（对比视图一次把两张图都带上，那就是纯文件形式）。
 */
export async function copyPathAsFile(paths) {
  const list = (Array.isArray(paths) ? paths : [paths]).filter(Boolean);
  if (!list.length) {
    toast("这条记录还没有本机路径，复制不了", "error");
    return false;
  }
  try {
    await invoke("copy_as_file", { paths: list });
    appTip(
      list.length > 1
        ? `已复制 ${list.length} 项文件，可直接粘`
        : "已复制，粘进微信 / Word 就是图片，粘进 Finder 是文件"
    );
    playCopyFeedback();
    return true;
  } catch (err) {
    toast(errText(err), "error");
    return false;
  }
}

/* --------------------------------------------------------------------------
 * 粘贴：和拖拽共用一条下游，只是来源换成系统剪贴板
 *
 * 为什么不在这里读 clipboardData：WKWebView 递出来的 File 是 0 字节（本文件顶部
 * 与 lib.rs 的注释都记着这条踩坑），paste 事件同样只有名字和类型。所以真正的读取
 * 在 Rust 侧 clip.rs：剪贴板里是文件就给原路径，是位图（截图）就落到 pastebox/
 * 当成文件。拿到路径后交给 routeDrop，三个视图各自的落点逻辑一行都不用改。
 * ------------------------------------------------------------------------ */
const pasteTextHandlers = {}; // 视图名 -> (text) => void
let lastPasteAt = 0; // keydown 与 paste 两条入口的去重时间戳

export function registerPasteTextHandler(viewName, fn) {
  pasteTextHandlers[viewName] = fn;
}

const EDITABLE_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);

function isEditable(node) {
  if (!node || !node.tagName) return false;
  return EDITABLE_TAGS.has(node.tagName) || node.isContentEditable === true;
}

/** 剪贴板里带文件/图片时，就算焦点在输入框也要走文件这条路（像微信里粘截图） */
function hasBinaryFlavor(ev) {
  const types = ev?.clipboardData?.types;
  if (!types || !types.length) return false;
  return Array.from(types).some(
    (t) => t === "Files" || t === "text/uri-list" || /png|tiff|bmp|jpeg|gif|image/i.test(t)
  );
}

async function runPaste(text) {
  let paths;
  try {
    paths = await invoke("paste_paths");
  } catch (err) {
    // 剪贴板里是纯文字：当前视图接了就走它的说法，否则老实地告诉用户
    const t = (text || "").trim();
    const fn = pasteTextHandlers[currentView()];
    if (t && fn) {
      fn(t);
      return;
    }
    toast(errText(err), "error");
    return;
  }
  if (!paths || !paths.length) {
    toast("剪贴板里没有文件或图片", "error");
    return;
  }
  if (!routeDrop(paths)) toast("当前视图不接收文件，请切到对比或传输视图", "error");
}

function handlePasteEvent(ev) {
  // 输入框里粘纯文字交给浏览器自己，抢过来只会把用户习惯打断
  if (isEditable(ev.target) && !hasBinaryFlavor(ev)) return;
  if (Date.now() - lastPasteAt < 500) return;
  lastPasteAt = Date.now();
  let text = "";
  try {
    text = ev.clipboardData?.getData("text/plain") || "";
  } catch (err) {
    console.warn("[paste] 读文字失败:", err);
  }
  ev.preventDefault();
  runPaste(text).catch((err) => console.error("[paste] 失败:", err));
}

/**
 * 装一次就好（main.js 入口处调）。
 * keydown 是兜底：焦点不在任何可编辑元素上时 WebKit 不一定把 paste 派发到页面，
 * 但按键一定能到；两条入口靠 lastPasteAt 去重，不会粘两遍。
 */
export function installPasteListener() {
  document.addEventListener("paste", (ev) => handlePasteEvent(ev), true);
  window.addEventListener("keydown", (ev) => {
    if (!(ev.metaKey || ev.ctrlKey) || ev.altKey || (ev.key || "").toLowerCase() !== "v") return;
    if (isEditable(ev.target)) return;
    if (Date.now() - lastPasteAt < 500) return;
    lastPasteAt = Date.now();
    runPaste("").catch((err) => console.error("[paste] 失败:", err));
  });
}

/* --------------------------------------------------------------------------
 * 格式化
 * ------------------------------------------------------------------------ */
export function fmtSize(n) {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${i === 0 ? Math.round(v) : v.toFixed(v < 10 ? 2 : 1)} ${units[i]}`;
}

/** 2026-02-11 14:03（跨平台，不用 locale 依赖） */
export function fmtTime(ms) {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  const p = (x) => String(x).padStart(2, "0");
  const sameDay = d.toDateString() === new Date().toDateString();
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  return sameDay ? hm : `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${hm}`;
}

const WEEKDAYS = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];

/**
 * 把时间归到「哪一个自然日」。用年月日三元组比对而不是把时间戳相减：
 * 夏令时那两天一天不是 24 小时，拿 86400000 当一天会让「昨天」算错
 */
function dayKey(ms) {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

/**
 * 相邻两条消息之间要不要插一条日期分隔线。返回 null 表示同一天，不用插。
 * `prevTs` 是流里它前面那一条的时间；传 null/undefined 表示前面还没有过消息
 * （首屏第一条、或刚往前补了一页），那时候也得出线，不然整段都没日期可看。
 * 措辞三档：今天只到月日、昨天只写「昨天」、更早带年份 —— 跟微信一致。
 */
export function fmtDayDivider(ts, prevTs) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  if (prevTs !== null && prevTs !== undefined && dayKey(prevTs) === dayKey(ts)) return null;
  const md = `${d.getMonth() + 1}月${d.getDate()}日`;
  const now = new Date();
  if (dayKey(ts) === dayKey(now.getTime())) return `${md} ${WEEKDAYS[d.getDay()]}`;
  const y = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  y.setDate(y.getDate() - 1);
  if (dayKey(ts) === dayKey(y.getTime())) return "昨天";
  return `${d.getFullYear()}年${md} ${WEEKDAYS[d.getDay()]}`;
}

/** 输入框里粘贴/输入的路径可能带引号或前导空格 */
export function cleanPath(p) {
  return String(p || "").trim().replace(/^"|"$/g, "");
}
