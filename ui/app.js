import { focusTextInputIfAllowed } from "./focus-helpers.mjs";
import { shouldTranslateOnInput, shouldTranslateOnEnter } from "./ime-guards.mjs";
import { canRetranslateNow } from "./retranslate.mjs";
import { isStableUpdate } from "./version.mjs";
import { settingsWindowTarget } from "./window-resize.mjs";
import { recordShortcut, shortcutLabels } from "./shortcuts.mjs";

const isMac = /Mac/i.test(navigator.platform);

const LANGUAGES = [
  { value: "auto", label: "自动检测" },
  { value: "zh-CHS", label: "中文简体" },
  { value: "zh-CHT", label: "中文繁体" },
  { value: "en", label: "英语" },
  { value: "ja", label: "日语" },
  { value: "ko", label: "韩语" },
  { value: "fr", label: "法语" },
  { value: "de", label: "德语" },
  { value: "ru", label: "俄语" },
  { value: "es", label: "西班牙语" }
];

const TTS_LANG_MAP = {
  "zh-CHS": "zh-CN", "zh-CN": "zh-CN",
  "zh-CHT": "zh-TW", "zh-TW": "zh-TW",
  "en": "en-US", "ja": "ja-JP", "ko": "ko-KR",
  "fr": "fr-FR", "de": "de-DE", "ru": "ru-RU", "es": "es-ES"
};

const TRANSLATE_ENGINES = [
  { value: "bing", label: "必应" },
  { value: "google", label: "Google" },
  { value: "microsoft", label: "微软" },
  { value: "transmart", label: "腾讯" },
  { value: "yandex", label: "Yandex" },
  { value: "iciba", label: "词霸" },
  { value: "llm", label: "AI 大模型" }
];

const PROXY_MODES = [
  { value: "system", label: "系统代理" },
  { value: "custom", label: "自定义" },
  { value: "none", label: "不使用" }
];

// LLM prompt presets — 两个可组合维度：风格（通用） + 行业。
// 选择后生成指定源语言 / 自动检测源语言两套提示词并覆盖保存。
const LLM_STYLE_PRESETS = [
  { value: "general", label: "通用翻译", clause: "" },
  { value: "concise", label: "简洁翻译", clause: "Be concise: keep the meaning faithful." },
  { value: "casual", label: "口语化", clause: "Translate into natural, colloquial everyday language, keeping the tone casual and idiomatic." },
  { value: "formal", label: "正式书面", clause: "Use formal written style with precise, standard vocabulary." }
];

const LLM_INDUSTRY_PRESETS = [
  { value: "none", label: "不限行业", role: "translator", clause: "" },
  { value: "tech", label: "IT 技术", role: "translator specializing in IT", clause: "Keep technical terms accurate and consistent with common industry usage (e.g. keep terms like API, SDK, JSON where appropriate)." },
  { value: "legal", label: "法律", role: "legal translator", clause: "Use precise legal terminology and keep the sentence structure faithful to the legal register." },
  { value: "medical", label: "医学", role: "medical translator", clause: "Use accurate medical terminology (anatomy, drug and clinical terms) and keep dosage and numbers exact." },
  { value: "finance", label: "金融", role: "financial translator", clause: "Use standard financial and accounting terminology. Keep numbers, currency, percentages and dates exact." },
  { value: "academic", label: "学术论文", role: "academic translator", clause: "Maintain the academic register, precise argumentation, and consistent technical terms and citations." },
  { value: "business", label: "商务邮件", role: "business communication translator", clause: "Translate into professional, courteous business correspondence with a clear and polite tone." },
  { value: "marketing", label: "市场营销", role: "marketing copy translator", clause: "Translate into natural, engaging marketing copy, adapting idioms and cultural references while preserving the brand voice." }
];

const PRESET_CUSTOM = "custom";

function buildPresetPrompts(styleVal, industryVal) {
  const style = LLM_STYLE_PRESETS.find(s => s.value === styleVal) || LLM_STYLE_PRESETS[0];
  const ind = LLM_INDUSTRY_PRESETS.find(i => i.value === industryVal) || LLM_INDUSTRY_PRESETS[0];
  const extra = [ind.clause, style.clause].filter(Boolean).join(" ");
  const tail = extra ? ` ${extra} Output only the translation, nothing else. Do not add explanations or notes.` : " Output only the translation, nothing else. Do not add explanations or notes.";
  return {
    prompt: `You are a professional ${ind.role}. Translate the following text from {from} to {to}.${tail}`,
    autoPrompt: `You are a professional ${ind.role}. Detect the source language and translate the following text to {to}.${tail}`
  };
}

// Find which (style, industry) combo produced the current prompts, or null.
function presetComboFor(prompt, autoPrompt) {
  const p = (prompt || "").trim();
  const a = (autoPrompt || "").trim();
  for (const s of LLM_STYLE_PRESETS) {
    for (const i of LLM_INDUSTRY_PRESETS) {
      const built = buildPresetPrompts(s.value, i.value);
      if (built.prompt === p && built.autoPrompt === a) return { style: s.value, industry: i.value };
    }
  }
  return null;
}

function presetSelectOptions(list, current, withCustom) {
  return list.map(x =>
    `<option value="${x.value}" ${x.value === current ? "selected" : ""}>${escapeHtml(x.label)}</option>`
  ).join("") + (withCustom ? `<option value="${PRESET_CUSTOM}" ${current === PRESET_CUSTOM ? "selected" : ""}>自定义</option>` : "");
}

// Auto-expand the advanced prompt editor when the user is already on custom
// prompts (so their customizations stay discoverable).
function llmAdvancedExpanded() {
  const cfg = state.settings?.llmConfig;
  if (!cfg) return false;
  return presetComboFor(cfg.prompt, cfg.autoPrompt) === null;
}

// Current combo (or "custom") for the two preset selects.
function presetComboCurrent() {
  const cfg = state.settings?.llmConfig;
  if (!cfg) return { style: PRESET_CUSTOM, industry: PRESET_CUSTOM };
  const combo = presetComboFor(cfg.prompt, cfg.autoPrompt);
  return combo || { style: PRESET_CUSTOM, industry: PRESET_CUSTOM };
}

// Measure the height the window needs to fit the whole app content (header +
// translation area + settings panel) without leaving blank space.
//
// IMPORTANT: the settings panel uses `flex: 1 1 auto`, so once the window has
// been enlarged the panel is stretched to fill the remaining space and its
// `offsetHeight`/`scrollHeight` no longer reflect the content's natural height.
// Reading those would make the window grow a little on every engine switch.
// Instead we measure the panel's *content* (its `.settings-section` children),
// which is unaffected by how tall the panel is stretched.
function applyPin() {
  const pinned = Boolean(state.settings && state.settings.pinOnTop);
  const btn = document.querySelector("#pin-btn");
  if (btn) {
    btn.classList.toggle("on", pinned);
    btn.setAttribute("aria-pressed", pinned ? "true" : "false");
    btn.title = pinned ? "取消置顶" : "置顶窗口";
    // 按钮里现在只有图标没有文字，辅助技术只能读到 label，所以状态变了要一起改。
    btn.setAttribute("aria-label", pinned ? "取消置顶" : "置顶窗口");
  }
  // 置顶状态是跟着设置存的，所以每次渲染都把它回写到窗口上：换设备/手改过
  // settings.json 之后，按钮和窗口不会各说各话。
  invoke?.("set_pin_on_top", { pinned }).catch(() => {});
}

function settingsHeight() {
  const appEl = document.querySelector(".bento-app");
  const header = document.querySelector(".header-block");
  const textBlock = document.querySelector(".text-block");
  const panel = document.querySelector("#settings-panel");
  if (appEl && header && textBlock && panel) {
    const appCs = getComputedStyle(appEl);
    const appPadding = parseFloat(appCs.paddingTop) + parseFloat(appCs.paddingBottom);
    const appGap = parseFloat(appCs.rowGap || appCs.gap) || 0;

    // Natural content height of the settings panel = its own vertical padding
    // plus the height of every visible section inside it.
    const panelCs = getComputedStyle(panel);
    let panelContent = parseFloat(panelCs.paddingTop) + parseFloat(panelCs.paddingBottom);
    panel.querySelectorAll(":scope > .settings-section").forEach(section => {
      if (getComputedStyle(section).display === "none") return;
      const sCs = getComputedStyle(section);
      panelContent +=
        section.offsetHeight +
        parseFloat(sCs.marginTop) +
        parseFloat(sCs.marginBottom);
    });

    // header + text-block + panel content, with two gaps between the three
    // top-level blocks, plus the app container padding.
    const total =
      header.offsetHeight +
      (parseFloat(getComputedStyle(textBlock).minHeight) || 0) +
      panelContent +
      appGap * 2 +
      appPadding;
    const measured = Math.ceil(total);
    if (measured > 0) return measured;
  }
  // Fallback estimate.
  let h = 560;
  if (state.settings?.textTranslateEngine === "llm") h += 200;
  if (state.settings?.proxyMode === "custom") h += 56;
  return h;
}

let settingsResizeQueue = Promise.resolve();

function resizeForSettings() {
  settingsResizeQueue = settingsResizeQueue.then(async () => {
    const panelOpen = state.settingsOpen;
    const current = window.innerHeight;
    const required = panelOpen ? settingsHeight() : 0;
    const target = settingsWindowTarget(
      current, required, state.settingsAddedHeight, state.settingsOpenedHeight
    );
    if (!panelOpen) {
      state.settingsAddedHeight = 0;
      state.settingsOpenedHeight = 0;
    }
    if (target === null || !invoke) return;

    const resized = await invoke("resize_main_window", { height: target });
    if (resized && panelOpen) {
      if (!state.settingsAddedHeight) state.settingsOpenedHeight = current;
      state.settingsAddedHeight += target - current;
    }
  }).catch(err => console.warn("Unable to resize Glance settings window", err));
}

let debounceTimer = null;
// Monotonic id for translation requests. Each new request supersedes older
// in-flight ones so their (stale) results are discarded, letting the user edit
// and re-translate at any time — even mid-translation.
let translateSeq = 0;

function clearTranslationTimer() {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = null;
}

function invalidateTranslation() {
  clearTranslationTimer();
  translateSeq++;
}

function translationContextKey(side) {
  const isLeft = side !== "right";
  const settings = state.settings || defaultSettings();
  return JSON.stringify({
    side: isLeft ? "left" : "right",
    text: (isLeft ? state.leftText : state.rightText).trim(),
    fromLang: isLeft ? settings.fromLang : settings.toLang,
    toLang: isLeft ? settings.toLang : settings.fromLang,
    engine: settings.textTranslateEngine,
    proxyMode: settings.proxyMode,
    customProxy: settings.customProxy,
    llmConfig: settings.textTranslateEngine === "llm" ? settings.llmConfig : null
  });
}

function isCurrentTranslation(seq, side, contextKey) {
  return seq === translateSeq &&
    state.activeSide === side &&
    translationContextKey(side) === contextKey;
}

function debouncedTranslate(side) {
  invalidateTranslation();
  const scheduledSeq = translateSeq;
  const source = side === "right" ? state.rightText : state.leftText;
  const text = (source || "").trim();
  if (!text) {
    state.textLoading = false;
    state.alternatives = [];
    state.detectedLang = "";
    if (side === "right") state.leftText = "";
    else state.rightText = "";
    updateSides();
    return;
  }

  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    if (scheduledSeq === translateSeq) translateText(side);
  }, 500);
}

// Changing a language or engine select leaves the *previous* result on screen,
// which used to mean one more Enter press to see the new one. Re-run the
// translation on the change instead. `awaitPersisted` matters for the engine:
// translate_text gets the languages as arguments, but the engine itself is read
// from the saved settings by the Rust side, so the write has to land first.
async function retranslateNow({ awaitPersisted = false } = {}) {
  invalidateTranslation();
  const revision = translateSeq;
  state.textLoading = false;
  updateSides();
  const s = state.settings;
  if (!s) return;

  let side = state.activeSide === "right" ? "right" : "left";
  // “自动检测”只能作为源语言。设置变化后，如果当前输入侧变成了
  // 目标为 auto 的无效方向，就回到仍然可翻译的另一侧。
  if (side === "right" && s.fromLang === "auto") side = "left";
  if (side === "left" && s.toLang === "auto") side = "right";
  state.activeSide = side;
  const inputText = side === "right" ? state.rightText : state.leftText;

  if (awaitPersisted) {
    try {
      await saveSettings();
    } catch (err) {
      // The backend still has the old configuration, so do not issue a request
      // that would appear successful while using stale settings.
      return;
    }
  }

  if (revision !== translateSeq) return;
  if (!canRetranslateNow({
    inputText,
    engine: s.textTranslateEngine,
    llmApiKey: s.llmConfig && s.llmConfig.apiKey,
  })) {
    // Keep the previous readable result, but prevent an older request from
    // committing after the user switched to an option that cannot translate.
    updateSides();
    return;
  }
  await translateText(side);
}

const app = document.querySelector("#app");
const mode = window.__APP_MODE__ || "main";
document.body.dataset.mode = mode.startsWith("overlay") ? "overlay" : "main";

let invoke, listen;

const state = {
  settings: null,
  overlay: null,
  status: "",
  statusType: "",
  loading: false,
  listenersBound: false,
  leftText: "",
  rightText: "",
  activeSide: "left",
  alternatives: [],
  textLoading: false,
  detectedLang: "",
  ttsPlaying: false,
  hotkeyRecording: false,
  settingsOpen: false,
  settingsAddedHeight: 0,
  settingsOpenedHeight: 0,
  textHistoryCache: []
};

function defaultSettings() {
  return {
    fromLang: "auto",
    toLang: "zh-CHS",
    captureToLang: "zh-CHS",
    clientele: "deskdict",
    client: "deskdict",
    vendor: "fanyiweb_navigation",
    inputChannel: "YoudaoDict_fanyiweb_navigation",
    appVersion: "10.3.0",
    abTest: "2",
    model: "default",
    screen: "1920*1080",
    osVersion: "14.0",
    network: "none",
    mid: "macos14.0",
    product: "macdict",
    yduuid: `web-${Date.now()}`,
    overlayOpacity: 0.92,
    overlayFontScale: 1,
    closeOnOutsideClick: true,
    autostart: false,
    githubUpdateNotifications: true,
    hotkey: isMac ? "Command+Option+S" : "CommandOrControl+Shift+X",
    copyHotkey: isMac ? "Command+Option+C" : "CommandOrControl+Shift+C",
    hotkeyEnabled: true,
    copyHotkeyEnabled: true,
    popupShortcutEnabled: true,
    textTranslateEngine: "bing",
    llmConfig: {
      baseUrl: "https://api.openai.com/v1/chat/completions",
      apiKey: "",
      model: "gpt-4o-mini",
      prompt: "You are a professional translator. Translate the following text from {from} to {to}. Only output the translation, nothing else. Do not add explanations or notes.",
      autoPrompt: "You are a professional translator. Detect the source language and translate the following text to {to}. Only output the translation, nothing else. Do not add explanations or notes.",
      maxTokens: 4096
    },
    popupShortcut: null,
    proxyMode: "system",
    customProxy: "",
    allowFallbackEngine: false,
    recordTextHistory: false,
    historyLimit: 200,
    cacheSize: 200,
    pinOnTop: false
  };
}

/* ── Helpers ── */

function escapeHtml(v) {
  return String(v).replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;")
    .replaceAll('"',"&quot;").replaceAll("'","&#39;");
}

function bindTranslationInput(input, side) {
  let composing = false;
  const writeState = () => {
    if (side === "right") state.rightText = input.value;
    else state.leftText = input.value;
    state.activeSide = side;
  };

  input.addEventListener("compositionstart", () => {
    if (input.readOnly) return;
    composing = true;
    invalidateTranslation();
    state.textLoading = false;
  });
  input.addEventListener("compositionend", () => {
    composing = false;
    if (input.readOnly) return;
    writeState();
    debouncedTranslate(side);
  });
  input.addEventListener("input", event => {
    if (input.readOnly || !shouldTranslateOnInput(event, composing)) return;
    writeState();
    // The input event sees the full value after the browser inserts the paste.
    if (event.inputType === "insertFromPaste") translateText(side);
    else debouncedTranslate(side);
  });
  input.addEventListener("keydown", event => {
    if (input.readOnly || !shouldTranslateOnEnter(event, composing)) return;
    event.preventDefault();
    writeState();
    translateText(side);
  });
}

async function settingsChangedAndRetranslate() {
  updateSides();
  await retranslateNow({ awaitPersisted: true });
}

function delay(ms) { return new Promise(r => setTimeout(r, ms)); }

function waitForNextPaint() {
  return new Promise((resolve) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(resolve);
    });
  });
}

function setCapturePreparing(active) {
  document.documentElement.classList.toggle("capture-preparing", active);
  document.body.classList.toggle("capture-preparing", active);
}

function languageOptions(current, autoDisabled, hideAuto) {
  return LANGUAGES.filter(l => !(hideAuto && l.value === "auto")).map(l =>
    `<option value="${l.value}" ${l.value === current ? "selected" : ""}${l.value === "auto" && autoDisabled ? " disabled" : ""}>${l.label}</option>`
  ).join("");
}

// Re-render the two language dropdowns preserving their current values. The
// "自动检测" option of one side is disabled when the other side is set to it,
// since both sides can't be "auto" at the same time.
function refreshLangSelects() {
  const from = document.querySelector("#from-lang");
  const to = document.querySelector("#to-lang");
  if (from) from.innerHTML = languageOptions(state.settings?.fromLang, state.settings?.toLang === "auto");
  if (to) to.innerHTML = languageOptions(state.settings?.toLang, state.settings?.fromLang === "auto");
}

function fallbackTargetLang(fromLang) {
  const detected = state.detectedLang;
  if (detected && detected !== "auto" && detected !== fromLang) return detected;
  return fromLang === "zh-CHS" ? "en" : "zh-CHS";
}

function swapLanguages() {
  if (!state.settings) return;
  const from = state.settings.fromLang;
  const to = state.settings.toLang;
  const nextFrom = to === "auto" ? fallbackTargetLang(from) : to;
  const nextTo = from === "auto" ? fallbackTargetLang(nextFrom) : from;
  state.settings.fromLang = nextFrom;
  state.settings.toLang = nextTo;
  // Keep the original text in its input pane when reversing direction.
  if (state.activeSide === "right") state.leftText = "";
  else state.rightText = "";
  refreshLangSelects();
  updateSides();
  // The engine reads its configuration from persisted settings; keep the same
  // ordering for language swaps so the UI and backend never drift apart.
  retranslateNow({ awaitPersisted: true }).catch(() => {});
}

function shortcutKeysHtml(hk) {
  const parts = shortcutLabels(hk, isMac);
  return parts.map(p => `<span class="shortcut-key">${escapeHtml(p)}</span>`).join(" + ");
}

function renderFatal(msg) {
  if (app) app.innerHTML = `<div class="bento-app"><div class="block" style="padding:20px"><span class="status-text error">启动失败: ${escapeHtml(msg)}</span></div></div>`;
}

/* ── Tauri bootstrap ── */

async function ensureTauriApi() {
  if (invoke && listen) return;
  const attempts = (window.__TAURI__ || window.__TAURI_INTERNALS__) ? 100 : 5;
  for (let i = 0; i < attempts; i++) {
    const t = window.__TAURI__;
    const ti = window.__TAURI_INTERNALS__;
    const nextInvoke = t?.core?.invoke || ti?.invoke;
    const nextListen = t?.event?.listen || ti?.event?.listen;
    if (nextInvoke) {
      invoke = nextInvoke;
      listen = nextListen || null;
      return;
    }
    await delay(20);
  }
  // Browser preview: keep the UI usable when the Tauri runtime is absent.
  invoke = async (cmd, args) => {
    if (cmd === "load_settings") return defaultSettings();
    if (cmd === "save_settings") return args?.settings || defaultSettings();
    if (cmd === "list_history" || cmd === "list_text_history") return [];
    if (cmd === "clear_translate_cache") return 0;
    if (cmd === "check_update" || cmd === "cached_update" || cmd === "set_shortcut_recording") return null;
    if (cmd === "shortcut_status") return [];
    if ([
      "resize_main_window",
      "hide_window",
      "close_overlay",
      "set_pin_on_top",
      "clear_text_history",
      "open_release_page",
    ].includes(cmd)) return null;
    throw new Error("当前是浏览器预览，截图/翻译需要桌面应用");
  };
  listen = async () => () => {};
}

async function loadSettings() { state.settings = await invoke("load_settings"); }

let settingsSaveQueue = Promise.resolve();

function saveSettings() {
  const settings = structuredClone(state.settings);
  const saved = settingsSaveQueue.then(() => invoke("save_settings", { settings }));
  // Keep later saves ordered after a failed write, while reporting it to the caller.
  settingsSaveQueue = saved.catch(() => {});
  return saved;
}

// 后台定时检查和系统通知由 Rust 负责。渲染或重载窗口只读取缓存。
let pendingUpdate = null;
let updateChecking = false;
let updateHint = "";
let updateSeq = 0;
let appVersion = "";
let savingUpdatePreference = false;

function renderUpdateRow() {
  const btn = document.querySelector("#check-update-btn");
  if (!btn) return;
  const toggle = document.querySelector("#github-update-notifications");
  const enabled = state.settings.githubUpdateNotifications !== false;
  toggle.classList.toggle("on", enabled);
  toggle.setAttribute("aria-pressed", String(enabled));
  toggle.disabled = savingUpdatePreference;
  document.querySelector("#app-version").textContent = appVersion || "—";
  btn.textContent = updateChecking ? "检查中…" : "检查更新";
  btn.disabled = updateChecking;
  const settings = document.querySelector("#settings-btn");
  const badge = document.querySelector("#update-badge");
  settings.classList.toggle("has-update", !!pendingUpdate);
  settings.title = pendingUpdate ? "设置 · 有新版本 " + pendingUpdate.latest : "设置";
  badge.hidden = !pendingUpdate;
  badge.textContent = pendingUpdate ? "新版 " + pendingUpdate.latest : "";
  const link = document.querySelector("#release-page-btn");
  link.textContent = pendingUpdate ? "下载新版" : "查看发布页";
  link.classList.toggle("available", !!pendingUpdate);
  const hint = document.querySelector("#update-hint");
  hint.textContent = updateHint;
  hint.hidden = !updateHint;
  const notes = document.querySelector("#release-notes");
  // Release 说明来自外部，只展示纯文本。
  notes.textContent = pendingUpdate?.notes?.trim() || "";
  notes.hidden = !notes.textContent;
  if (state.settingsOpen && btn.offsetHeight) resizeForSettings();
}

function showUpdateResult(info, manual) {
  updateSeq++;
  if (info?.current) appVersion = info.current;
  pendingUpdate = isStableUpdate(info?.latest, info?.current) ? info : null;
  if (pendingUpdate) updateHint = "发现新版本 " + pendingUpdate.latest;
  else if (manual) updateHint = info ? "已是最新版本" : "DDR-DR/Glance 暂无正式版本";
  else updateHint = "";
  renderUpdateRow();
}

async function runUpdateCheck() {
  if (updateChecking) return;
  updateSeq++;
  updateChecking = true;
  updateHint = "";
  renderUpdateRow();
  try {
    showUpdateResult(await invoke("check_update"), true);
  } catch (err) {
    updateHint = String(err || "检查失败，请稍后再试");
  } finally {
    updateChecking = false;
    renderUpdateRow();
  }
}

async function toggleUpdateNotifications() {
  if (savingUpdatePreference) return;
  const before = state.settings.githubUpdateNotifications !== false;
  savingUpdatePreference = true;
  state.settings.githubUpdateNotifications = !before;
  updateSeq++;
  renderUpdateRow();
  try {
    await saveSettings();
    if (before) {
      pendingUpdate = null;
      updateHint = "";
    }
  } catch (err) {
    state.settings.githubUpdateNotifications = before;
    updateHint = "更新提醒设置未保存，" + String(err);
  } finally {
    savingUpdatePreference = false;
    renderUpdateRow();
  }
}

function bindUpdateRow() {
  document.querySelector("#github-update-notifications").addEventListener("click", toggleUpdateNotifications);
  document.querySelector("#check-update-btn").addEventListener("click", runUpdateCheck);
  document.querySelector("#release-page-btn").addEventListener("click", async () => {
    try {
      await invoke("open_release_page");
    } catch {
      updateHint = "无法打开发布页，请在浏览器访问 github.com/DDR-DR/Glance/releases";
      renderUpdateRow();
    }
  });
  renderUpdateRow();
  if (!appVersion) {
    window.__TAURI__?.app?.getVersion?.().then(version => {
      appVersion = version;
      renderUpdateRow();
    }).catch(() => {});
  }
  // 启动检查可能在事件监听注册前完成，缓存不能覆盖后来的手动结果。
  if (state.settings.githubUpdateNotifications !== false && updateSeq === 0) {
    invoke("cached_update").then(info => {
      if (info && updateSeq === 0) showUpdateResult(info, false);
    }).catch(() => {});
  }
}

async function bindMainListeners() {
  if (state.listenersBound || mode !== "main") return;
  if (!listen) {
    state.listenersBound = true;
    return;
  }
  await listen("updates:checked", ({ payload }) => {
    if (state.settings?.githubUpdateNotifications !== false && !updateChecking) {
      showUpdateResult(payload, false);
    }
  });
  await listen("workflow:state", (event) => {
    const p = event.payload || {};
    state.loading = Boolean(p.busy);
    if (typeof p.message === "string") { state.status = p.message; state.statusType = p.type || ""; }
    if (!p.busy && (!p.message || p.type === "error")) {
      setCapturePreparing(false);
    }
    updateSides();
  });
  await listen("shortcut:recorded", ({ payload }) => {
    const field = shortcutRows[payload]?.[1];
    if (field && finishRecording) finishRecording(state.settings[field]);
  });
  await listen("main:focus-text-input", () => {
    focusTextInputIfAllowed({
      mode,
      hotkeyRecording: state.hotkeyRecording,
      input: document.querySelector(state.activeSide === "right" ? "#text-input-right" : "#text-input"),
    });
  });
  state.listenersBound = true;
}

/* ── Main view render ── */

function renderMain() {
  if (!state.settings) {
    app.innerHTML = `<div class="bento-app"><div class="block" style="padding:20px"><span class="status-text">正在加载…</span></div></div>`;
    return;
  }

  app.innerHTML = `
    <div class="bento-app${state.settingsOpen ? " settings-open" : ""}">
      <div class="block header-block" data-tauri-drag-region>
        <div class="header-left">
          <div class="app-title">Glance</div>
          <div class="lang-pill">
            <select id="from-lang">${languageOptions(state.settings.fromLang, state.settings.toLang === "auto")}</select>
            <button type="button" class="lang-swap" id="lang-swap" title="交换源语言和目标语言" aria-label="交换源语言和目标语言">⇄</button>
            <select id="to-lang">${languageOptions(state.settings.toLang, state.settings.fromLang === "auto")}</select>
          </div>
        </div>
        <div class="header-right">
          <button class="pin-btn${state.settings.pinOnTop ? " on" : ""}" id="pin-btn" title="置顶窗口" aria-label="置顶窗口" aria-pressed="${state.settings.pinOnTop ? "true" : "false"}"><svg class="pin-ico" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false"><rect x="3" y="2.2" width="10" height="4.4" rx="1.8"/><rect x="7" y="6.2" width="2" height="5.4" rx="1"/><path d="M6.3 11.6h3.4L8 14.4z"/></svg></button>
          <button class="capture-btn" id="capture-btn" title="截图翻译">⛶ <span class="btn-label">截图翻译</span></button>
          <div class="lang-pill capture-pill" title="截图翻译目标语言">
            <span class="lang-icon">⛶</span>
            <select id="capture-to-lang">${languageOptions(state.settings.captureToLang, true, true)}</select>
          </div>
          <button class="settings-btn" id="settings-btn" title="设置">⚙</button>
        </div>
      </div>

      <div class="block text-block">
        <div class="text-col input-col">
          <div class="input-wrap">
            <textarea class="input-area" id="text-input" placeholder="输入要翻译的文本..." rows="3"></textarea>
          </div>
          <div class="meta-info">
            <span class="detect-tag" id="detected-lang" style="display:none"></span>
            <span class="status-text" id="status-left" style="display:none"></span>
            <span class="output-alternatives" id="alternatives-left" style="display:none"></span>
            <button class="tts-btn" id="tts-btn" title="朗读">🔊</button>
          </div>
        </div>
        <div class="text-col output-col">
          <div class="input-wrap">
            <textarea class="input-area" id="text-input-right" placeholder="输入要翻译的文本..." rows="3"></textarea>
          </div>
          <div class="meta-info">
            <span class="detect-tag" id="detected-lang-right" style="display:none"></span>
            <span class="status-text" id="status-right" style="display:none"></span>
            <span class="output-alternatives" id="alternatives-right" style="display:none"></span>
            <button class="tts-btn" id="tts-btn-right" title="朗读">🔊</button>
          </div>
        </div>
      </div>

      <div class="settings-panel" id="settings-panel" style="${state.settingsOpen ? "" : "display:none"}">
        <div class="settings-section">
          <button class="section-header" id="sec-translate-toggle" type="button">
            <span class="section-arrow">▾</span> 翻译设置
          </button>
          <div class="section-body" id="sec-translate-body">
            <div class="settings-row">
              <span class="settings-label">翻译引擎</span>
              <div class="engine-switcher" id="engine-switcher">
                ${TRANSLATE_ENGINES.map(e =>
                  `<button class="engine-btn ${state.settings.textTranslateEngine === e.value ? "active" : ""}" data-engine="${e.value}">${e.label}</button>`
                ).join("")}
              </div>
            </div>
            <div class="settings-row">
              <span class="settings-label">网络代理</span>
              <div class="engine-switcher" id="proxy-switcher">
                ${PROXY_MODES.map(p =>
                  `<button class="engine-btn ${state.settings.proxyMode === p.value ? "active" : ""}" data-proxy="${p.value}">${p.label}</button>`
                ).join("")}
              </div>
            </div>
            <div class="settings-row" id="custom-proxy-row" style="${state.settings.proxyMode === "custom" ? "" : "display:none"}">
              <span class="settings-label">代理地址</span>
              <input class="settings-input" id="custom-proxy" type="text"
                      value="${escapeHtml(state.settings.customProxy || "")}"
                      placeholder="http://127.0.0.1:7890" />
            </div>
            <div class="settings-row">
              <span class="settings-label">失败时使用备用引擎
                <span class="settings-hint">开启后，原文可能发送给另一家翻译服务</span>
              </span>
              <button class="toggle ${state.settings.allowFallbackEngine ? "on" : ""}" id="allow-fallback-engine" aria-pressed="${Boolean(state.settings.allowFallbackEngine)}"></button>
            </div>
          </div>
        </div>
        <div class="settings-section">
          <button class="section-header" id="sec-general-toggle" type="button">
            <span class="section-arrow">▸</span> 通用设置 <span id="update-badge" hidden></span>
          </button>
          <div class="section-body" id="sec-general-body" style="display:none">
            <div class="settings-row">
              <span class="settings-label">开机自启</span>
              <button class="toggle ${state.settings.autostart ? "on" : ""}" id="autostart" aria-pressed="${state.settings.autostart}"></button>
            </div>
            ${shortcutRows.map(shortcutMarkup).join("")}
            <div id="shortcut-notice" role="alert" class="settings-notice" hidden></div>
            <div class="settings-row github-update-row">
              <div>
                <div class="settings-label">GitHub 更新提醒</div>
                <div class="settings-hint" id="github-update-source">DDR-DR/Glance · 启动时及每 6 小时检查正式版</div>
              </div>
              <button type="button" class="toggle" id="github-update-notifications" aria-label="GitHub 更新提醒" aria-describedby="github-update-source"></button>
            </div>
            <div class="settings-row version-row">
              <span class="settings-label">当前版本 <span id="app-version">—</span></span>
              <div class="update-row">
                <button type="button" class="update-btn" id="check-update-btn">检查更新</button>
                <button type="button" class="update-btn" id="release-page-btn">查看发布页</button>
              </div>
            </div>
            <div class="settings-hint" role="status" id="update-hint" hidden></div>
            <div id="release-notes" hidden></div>
          </div>
        </div>
        <div class="settings-section" id="llm-settings" style="${state.settings.textTranslateEngine === "llm" ? "" : "display:none"}">
          <button class="section-header" id="sec-llm-toggle" type="button">
            <span class="section-arrow">▾</span> AI 大模型
          </button>
          <div class="section-body" id="sec-llm-body">
            <div class="settings-row">
              <span class="settings-label">API 地址 (OpenAI)</span>
              <input class="settings-input" id="llm-base-url" type="text"
                      value="${escapeHtml(state.settings.llmConfig.baseUrl)}"
                      placeholder="https://api.openai.com/v1/chat/completions" />
            </div>
            <div class="settings-row">
              <span class="settings-label">API Key</span>
              <input class="settings-input" id="llm-api-key" type="password"
                      value="${escapeHtml(state.settings.llmConfig.apiKey)}"
                      placeholder="sk-..." />
            </div>
            <div class="settings-row">
              <span class="settings-label">模型</span>
              <input class="settings-input" id="llm-model" type="text"
                      value="${escapeHtml(state.settings.llmConfig.model)}"
                      placeholder="gpt-4o-mini" />
            </div>
            <div class="settings-row connection-row">
              <button type="button" id="test-llm-btn" class="update-btn">检测连接</button>
              <span class="settings-hint" id="llm-test-hint" role="status">仅向当前模型发送一条简短测试消息</span>
            </div>
            <div class="settings-row">
              <span class="settings-label">最大输出 Tokens</span>
              <input class="settings-input" id="llm-max-tokens" type="number" min="1"
                      value="${escapeHtml(state.settings.llmConfig.maxTokens || 4096)}" />
            </div>
            <div class="settings-row">
              <span class="settings-label">提示词预设
                <span class="settings-hint">风格与行业可组合，选择后覆盖下方自定义提示词</span>
              </span>
              <div class="preset-selects">
                <select class="settings-input settings-select" id="llm-style-preset" title="翻译风格">
                  ${presetSelectOptions(LLM_STYLE_PRESETS, presetComboCurrent().style, true)}
                </select>
                <select class="settings-input settings-select" id="llm-industry-preset" title="行业术语">
                  ${presetSelectOptions(LLM_INDUSTRY_PRESETS, presetComboCurrent().industry, true)}
                </select>
              </div>
            </div>
            <div class="settings-row">
              <span class="settings-label" style="flex:0 0 auto">
                高级选项
                <span class="settings-hint">自定义提示词</span>
              </span>
              <button class="clear-btn" id="llm-advanced-toggle">${llmAdvancedExpanded() ? "收起" : "展开"}</button>
            </div>
            <div class="llm-advanced" id="llm-advanced" style="${llmAdvancedExpanded() ? "" : "display:none"}">
              <div class="settings-row settings-row-vertical">
                <span class="settings-label">提示词（指定源语言）
                  <span class="settings-hint">可用 {from} / {to} 表示源/目标语言</span>
                </span>
                <textarea class="settings-input settings-textarea" id="llm-prompt" rows="4"
                        placeholder="${escapeHtml(defaultSettings().llmConfig.prompt)}">${escapeHtml(state.settings.llmConfig.prompt || "")}</textarea>
              </div>
              <div class="settings-row settings-row-vertical">
                <span class="settings-label">提示词（自动检测源语言）
                  <span class="settings-hint">源语言为“自动检测”时使用，可用 {to}</span>
                </span>
                <textarea class="settings-input settings-textarea" id="llm-auto-prompt" rows="4"
                        placeholder="${escapeHtml(defaultSettings().llmConfig.autoPrompt)}">${escapeHtml(state.settings.llmConfig.autoPrompt || "")}</textarea>
              </div>
            </div>
          </div>
        </div>
        <div class="settings-section">
          <button class="section-header" id="sec-storage-toggle" type="button">
            <span class="section-arrow">▸</span> 存储
          </button>
          <div class="section-body" id="sec-storage-body" style="display:none">
            <div class="settings-row">
              <span class="settings-label">记录文本翻译历史
                <span class="settings-hint">关闭时不会把完整原文和译文写入历史文件</span>
              </span>
              <button class="toggle ${state.settings.recordTextHistory ? "on" : ""}" id="record-text-history" aria-pressed="${Boolean(state.settings.recordTextHistory)}"></button>
            </div>
            <div class="settings-row">
              <span class="settings-label">历史记录上限
                <span class="settings-hint">建议 200，范围 0–2000（0 = 不记录）</span>
              </span>
              <input class="settings-input" id="history-limit" type="number" min="0" max="2000"
                      placeholder="200"
                      value="${escapeHtml(state.settings.historyLimit ?? 200)}" />
            </div>
            <div class="settings-row">
              <span class="settings-label">翻译缓存上限（条）
                <span class="settings-hint">建议 200，范围 0–1000（0 = 关闭）</span>
              </span>
              <input class="settings-input" id="cache-size" type="number" min="0" max="1000"
                      placeholder="200"
                      value="${escapeHtml(state.settings.cacheSize ?? 200)}" />
            </div>
            <div class="settings-row">
              <span class="settings-label">文本翻译历史</span>
              <div class="history-actions">
                <button class="clear-btn" id="view-history-btn">查看</button>
                <button class="clear-btn" id="clear-history-btn">清空</button>
              </div>
            </div>
            <div class="history-list" id="history-list" style="display:none"></div>
            <div class="settings-row">
              <span class="settings-label">翻译缓存</span>
              <button class="clear-btn" id="clear-cache-btn">清空</button>
            </div>
          </div>
        </div>
      </div>
    </div>`;

  // Restore input
  const inp = document.querySelector("#text-input");
  const inpR = document.querySelector("#text-input-right");

  updateSides();

// Events
  bindTranslationInput(inp, "left");
  bindTranslationInput(inpR, "right");

  // Switching language re-translates right away — no Enter needed.
  document.querySelector("#from-lang").addEventListener("change", e => {
    state.settings.fromLang = e.target.value;
    refreshLangSelects();
    settingsChangedAndRetranslate().catch(() => {});
  });
  document.querySelector("#to-lang").addEventListener("change", e => {
    state.settings.toLang = e.target.value;
    refreshLangSelects();
    settingsChangedAndRetranslate().catch(() => {});
  });
  document.querySelector("#lang-swap").addEventListener("click", e => {
    e.stopPropagation();
    swapLanguages();
  });
  document.querySelector("#capture-to-lang").addEventListener("change", e => {
    state.settings.captureToLang = e.target.value;
    saveSettings().catch(() => {});
  });

  document.querySelector("#settings-btn").addEventListener("click", e => {
    e.stopPropagation();
    state.settingsOpen = !state.settingsOpen;
    const panel = document.querySelector("#settings-panel");
    const btn = e.currentTarget;
    panel.style.display = state.settingsOpen ? "" : "none";
    document.querySelector(".bento-app")?.classList.toggle("settings-open", state.settingsOpen);
    btn.classList.toggle("open", state.settingsOpen);
    resizeForSettings();
  });

  document.querySelector("#autostart").addEventListener("click", e => {
    state.settings.autostart = !state.settings.autostart;
    e.currentTarget.classList.toggle("on", state.settings.autostart);
    e.currentTarget.setAttribute("aria-pressed", state.settings.autostart);
    saveSettings().catch(() => {});
  });
  document.querySelector("#tts-btn").addEventListener("click", speakInput);
  document.querySelector("#tts-btn-right").addEventListener("click", speakInput);

  // 版本 / 检查更新
  bindUpdateRow();

  // 置顶：状态从 settings 走，按钮高亮和窗口实际 topmost 都由 applyPin 同步。
  document.querySelector("#pin-btn").addEventListener("click", e => {
    e.stopPropagation();
    state.settings.pinOnTop = !state.settings.pinOnTop;
    applyPin();
    saveSettings().catch(() => {});
  });
  document.querySelector("#capture-btn").addEventListener("click", e => { e.stopPropagation(); startCapture(); });
  bindShortcuts();

  // Engine switcher
  document.querySelectorAll("#engine-switcher .engine-btn").forEach(btn => {
    btn.addEventListener("click", e => {
      e.stopPropagation();
      const newEngine = e.currentTarget.dataset.engine;
      state.settings.textTranslateEngine = newEngine;
      // The engine is read from the saved settings by the Rust side, so this one
      // waits for the write before re-running the translation.
      retranslateNow({ awaitPersisted: true }).catch(() => {});
      // Update active state
      document.querySelectorAll("#engine-switcher .engine-btn").forEach(b => b.classList.toggle("active", b.dataset.engine === newEngine));
      // Toggle LLM settings visibility
      const llmSettings = document.querySelector("#llm-settings");
      if (llmSettings) llmSettings.style.display = newEngine === "llm" ? "" : "none";
      // Resize window only while the settings panel is open; otherwise keep the
      // compact translation view unchanged.
      if (state.settingsOpen) {
        resizeForSettings();
      }
    });
  });

  // Proxy mode switcher
  document.querySelectorAll("#proxy-switcher .engine-btn").forEach(btn => {
    btn.addEventListener("click", e => {
      e.stopPropagation();
      const newMode = e.currentTarget.dataset.proxy;
      state.settings.proxyMode = newMode;
      document.querySelectorAll("#proxy-switcher .engine-btn").forEach(b => b.classList.toggle("active", b.dataset.proxy === newMode));
      const customRow = document.querySelector("#custom-proxy-row");
      if (customRow) customRow.style.display = newMode === "custom" ? "" : "none";
      settingsChangedAndRetranslate().catch(() => {});
      if (state.settingsOpen) {
        resizeForSettings();
      }
    });
  });
  const customProxyInput = document.querySelector("#custom-proxy");
  if (customProxyInput) customProxyInput.addEventListener("change", e => {
    state.settings.customProxy = e.target.value.trim();
    settingsChangedAndRetranslate().catch(() => {});
  });
  document.querySelector("#allow-fallback-engine")?.addEventListener("click", e => {
    state.settings.allowFallbackEngine = !state.settings.allowFallbackEngine;
    e.currentTarget.classList.toggle("on", state.settings.allowFallbackEngine);
    e.currentTarget.setAttribute("aria-pressed", String(state.settings.allowFallbackEngine));
    saveSettings().catch(() => {});
  });

  // LLM config inputs
  const baseUrlInput = document.querySelector("#llm-base-url");
  const apiKeyInput = document.querySelector("#llm-api-key");
  const modelInput = document.querySelector("#llm-model");
  const promptInput = document.querySelector("#llm-prompt");
  const autoPromptInput = document.querySelector("#llm-auto-prompt");
  const testButton = document.getElementById("test-llm-btn");
  const testHint = document.getElementById("llm-test-hint");
  let probeVersion = 0;
  let saveError = "";
  for (const [input, name] of [[baseUrlInput, "baseUrl"], [apiKeyInput, "apiKey"], [modelInput, "model"]]) {
    input.addEventListener("input", () => {
      probeVersion++;
      testHint.textContent = "";
      testButton.disabled = false;
    });
    input.addEventListener("change", () => {
      // Editing an endpoint or testing it must not send the current translation.
      invalidateTranslation();
      state.textLoading = false;
      state.settings.llmConfig[name] = input.value.trim();
      updateSides();
      saveSettings().then(() => { saveError = ""; }).catch(err => {
        saveError = String(err);
        testHint.dataset.kind = "error";
        testHint.textContent = saveError;
      });
    });
  }
  testButton.addEventListener("click", async () => {
    const version = ++probeVersion;
    const params = {
      baseUrl: baseUrlInput.value.trim(),
      apiKey: apiKeyInput.value.trim(),
      model: modelInput.value.trim(),
    };
    testButton.disabled = true;
    testHint.dataset.kind = "";
    testHint.textContent = "正在连接…";
    try {
      await settingsSaveQueue;
      if (version !== probeVersion) return;
      if (saveError) throw saveError;
      await invoke("test_llm_connection", params);
      if (version !== probeVersion) return;
      testHint.dataset.kind = "ok";
      testHint.textContent = "连接成功，模型已返回有效内容";
    } catch (err) {
      if (version !== probeVersion) return;
      testHint.dataset.kind = "error";
      testHint.textContent = String(err);
    } finally {
      if (version === probeVersion) {
        testButton.disabled = false;
        if (state.settingsOpen) resizeForSettings();
      }
    }
  });
  if (promptInput) promptInput.addEventListener("change", e => {
    state.settings.llmConfig.prompt = e.target.value;
    syncPresetSelects();
    settingsChangedAndRetranslate().catch(() => {});
  });
  if (autoPromptInput) autoPromptInput.addEventListener("change", e => {
    state.settings.llmConfig.autoPrompt = e.target.value;
    syncPresetSelects();
    settingsChangedAndRetranslate().catch(() => {});
  });

  // Keep both preset selects in sync when the user edits the prompts.
  function syncPresetSelects() {
    const styleSel = document.querySelector("#llm-style-preset");
    const indSel = document.querySelector("#llm-industry-preset");
    const combo = presetComboFor(state.settings.llmConfig.prompt, state.settings.llmConfig.autoPrompt);
    if (styleSel) styleSel.value = combo ? combo.style : PRESET_CUSTOM;
    if (indSel) indSel.value = combo ? combo.industry : PRESET_CUSTOM;
  }

  // Presets: style + industry combine into one prompt pair. Changing either
  // rebuilds the prompts and saves. Selecting "自定义" keeps the textareas.
  function applyPresetCombo(styleVal, industryVal) {
    if (styleVal === PRESET_CUSTOM || industryVal === PRESET_CUSTOM) return;
    const built = buildPresetPrompts(styleVal, industryVal);
    state.settings.llmConfig.prompt = built.prompt;
    state.settings.llmConfig.autoPrompt = built.autoPrompt;
    const p = document.querySelector("#llm-prompt");
    const a = document.querySelector("#llm-auto-prompt");
    if (p) p.value = built.prompt;
    if (a) a.value = built.autoPrompt;
    settingsChangedAndRetranslate().catch(() => {});
  }

  document.querySelector("#llm-style-preset")?.addEventListener("change", e => {
    const indSel = document.querySelector("#llm-industry-preset");
    applyPresetCombo(e.target.value, indSel ? indSel.value : PRESET_CUSTOM);
  });
  document.querySelector("#llm-industry-preset")?.addEventListener("change", e => {
    const styleSel = document.querySelector("#llm-style-preset");
    applyPresetCombo(styleSel ? styleSel.value : PRESET_CUSTOM, e.target.value);
  });

  // Settings sections: collapse/expand by category.
  document.querySelectorAll(".section-header").forEach(header => {
    header.addEventListener("click", e => {
      e.stopPropagation();
      const body = header.parentElement.querySelector(":scope > .section-body");
      if (!body) return;
      const expanded = body.style.display !== "none";
      body.style.display = expanded ? "none" : "";
      header.querySelector(".section-arrow").textContent = expanded ? "▸" : "▾";
      if (state.settingsOpen) {
        resizeForSettings();
      }
    });
  });

  // Advanced section toggle (custom prompt editor).
  document.querySelector("#llm-advanced-toggle")?.addEventListener("click", e => {
    e.stopPropagation();
    const box = document.querySelector("#llm-advanced");
    const btn = e.currentTarget;
    if (!box) return;
    const expanded = box.style.display !== "none";
    box.style.display = expanded ? "none" : "";
    btn.textContent = expanded ? "展开" : "收起";
    if (state.settingsOpen) {
      resizeForSettings();
    }
  });
  const maxTokensInput = document.querySelector("#llm-max-tokens");
  if (maxTokensInput) maxTokensInput.addEventListener("change", e => {
    const v = parseInt(e.target.value, 10);
    state.settings.llmConfig.maxTokens = Number.isFinite(v) && v > 0 ? v : 4096;
    maxTokensInput.value = state.settings.llmConfig.maxTokens;
    settingsChangedAndRetranslate().catch(() => {});
  });

  // Storage section: limits + clear buttons
  document.querySelector("#record-text-history")?.addEventListener("click", e => {
    state.settings.recordTextHistory = !state.settings.recordTextHistory;
    e.currentTarget.classList.toggle("on", state.settings.recordTextHistory);
    e.currentTarget.setAttribute("aria-pressed", String(state.settings.recordTextHistory));
    saveSettings().catch(() => {});
  });
  const historyLimitInput = document.querySelector("#history-limit");
  if (historyLimitInput) historyLimitInput.addEventListener("change", e => {
    let v = parseInt(e.target.value, 10);
    if (!Number.isFinite(v)) v = 200;
    v = Math.min(2000, Math.max(0, v));
    state.settings.historyLimit = v;
    historyLimitInput.value = v;
    saveSettings().catch(() => {});
  });
  const cacheSizeInput = document.querySelector("#cache-size");
  if (cacheSizeInput) cacheSizeInput.addEventListener("change", e => {
    let v = parseInt(e.target.value, 10);
    if (!Number.isFinite(v)) v = 200;
    v = Math.min(1000, Math.max(0, v));
    state.settings.cacheSize = v;
    cacheSizeInput.value = v;
    saveSettings().catch(() => {});
  });
  document.querySelector("#clear-history-btn")?.addEventListener("click", e => {
    e.stopPropagation();
    invoke?.("clear_text_history").then(() => {
      const btn = document.querySelector("#clear-history-btn");
      if (btn) { btn.textContent = "已清空"; setTimeout(() => { if (btn) btn.textContent = "清空"; }, 1200); }
      const list = document.querySelector("#history-list");
      if (list) { list.innerHTML = ""; list.style.display = "none"; }
      const viewBtn = document.querySelector("#view-history-btn");
      if (viewBtn) viewBtn.textContent = "查看";
    }).catch(() => {});
  });
  document.querySelector("#view-history-btn")?.addEventListener("click", e => {
    e.stopPropagation();
    const btn = e.currentTarget;
    const list = document.querySelector("#history-list");
    if (!list) return;
    if (list.style.display !== "none") {
      list.style.display = "none";
      btn.textContent = "查看";
      return;
    }
    invoke?.("list_text_history").then(items => {
      state.textHistoryCache = items || [];
      const visible = state.textHistoryCache.slice(0, 20);
      if (visible.length === 0) {
        list.innerHTML = `<div class="history-empty">暂无历史记录</div>`;
      } else {
        list.innerHTML = visible.map(item => {
          const time = new Date(item.createdAt).toLocaleString();
          const lang = `${item.fromLang} → ${item.toLang}`;
          return `<div class="history-item" data-id="${escapeHtml(item.id)}">
            <div class="history-text"><span class="history-src">${escapeHtml(item.source)}</span><span class="history-arrow">→</span><span class="history-dst">${escapeHtml(item.translated)}</span></div>
            <div class="history-meta">${escapeHtml(time)} · ${escapeHtml(lang)} · ${escapeHtml(item.engine)}</div>
          </div>`;
        }).join("");
      }
      list.style.display = "";
      btn.textContent = "收起";
      if (state.settingsOpen) {
        resizeForSettings();
      }
    }).catch(() => {});
  });
  // Clicking a history entry restores the source → result pair in the text area.
  document.querySelector("#history-list")?.addEventListener("click", e => {
    const itemEl = e.target.closest(".history-item");
    if (!itemEl) return;
    const item = state.textHistoryCache.find(x => x.id === itemEl.dataset.id);
    if (!item) return;
    invalidateTranslation();
    state.textLoading = false;
    if (item.sourceSide === "right") {
      state.leftText = item.translated;
      state.rightText = item.source;
      state.activeSide = "right";
    } else {
      state.leftText = item.source;
      state.rightText = item.translated;
      state.activeSide = "left";
    }
    updateSides();
  });
  document.querySelector("#clear-cache-btn")?.addEventListener("click", e => {
    e.stopPropagation();
    invoke?.("clear_translate_cache").then(count => {
      const btn = document.querySelector("#clear-cache-btn");
      if (btn) { btn.textContent = `已清空 ${count} 条`; setTimeout(() => { if (btn) btn.textContent = "清空"; }, 1500); }
    }).catch(() => {});
  });

  // 启动时把已保存的置顶状态回写到窗口上（Rust 侧 setup 阶段窗口可能还没建好）。
  applyPin();
  (state.activeSide === "right" ? inpR : inp).focus();
}

/* ── Partial DOM updates ── */

// Render both text columns: which side is the current source (read/write),
// which side shows the result (read-only when the language rules require it),
// plus the meta rows (detect tag + TTS on the source side, status +
// alternatives on the result side).
function updateSides() {
  const left = document.querySelector("#text-input");
  const right = document.querySelector("#text-input-right");
  if (!left || !right) return;

  left.value = state.leftText;
  right.value = state.rightText;

  const fromLang = state.settings?.fromLang || "auto";
  const toLang = state.settings?.toLang || "zh-CHS";
  // 目标语言为“自动检测”时无法从左→右翻译；源语言为“自动检测”时无法从右→左翻译。
  const leftLocked = toLang === "auto";
  const rightLocked = fromLang === "auto";

  left.readOnly = leftLocked;
  right.readOnly = rightLocked;
  left.placeholder = leftLocked ? "目标语言为“自动检测”，不能在此输入" : "输入要翻译的文本…";
  right.placeholder = rightLocked ? "源语言为“自动检测”，不能在此输入" : "输入要翻译的文本…";

  let sourceSide = state.activeSide;
  if (rightLocked) sourceSide = "left";
  if (leftLocked) sourceSide = "right";
  const outputSide = sourceSide === "left" ? "right" : "left";

  // Detect tag follows the source side.
  const detectL = document.querySelector("#detected-lang");
  const detectR = document.querySelector("#detected-lang-right");
  for (const el of [detectL, detectR]) if (el) el.style.display = "none";
  if (state.detectedLang) {
    const label = LANGUAGES.find(l => l.value === state.detectedLang)?.label || state.detectedLang;
    const el = sourceSide === "left" ? detectL : detectR;
    if (el) {
      el.textContent = `检测: ${label}`;
      el.style.display = "";
    }
  }

  // TTS button follows the source side.
  const ttsL = document.querySelector("#tts-btn");
  const ttsR = document.querySelector("#tts-btn-right");
  for (const el of [ttsL, ttsR]) if (el) el.style.display = "none";
  const tts = sourceSide === "left" ? ttsL : ttsR;
  if (tts) {
    tts.style.display = "";
    tts.classList.toggle("speaking", state.ttsPlaying);
  }

  // Status + alternatives live on the result side.
  updateOutputMeta("#status-left", "#alternatives-left", outputSide === "left");
  updateOutputMeta("#status-right", "#alternatives-right", outputSide === "right");

  const btn = document.querySelector("#capture-btn");
  if (btn) btn.disabled = state.loading;
}

function updateOutputMeta(statusSel, altSel, visible) {
  const statusEl = document.querySelector(statusSel);
  const altEl = document.querySelector(altSel);
  if (!statusEl || !altEl) return;

  if (!visible) {
    statusEl.innerHTML = "";
    statusEl.style.display = "none";
    altEl.innerHTML = "";
    altEl.style.display = "none";
    return;
  }

  if (state.textLoading) {
    statusEl.style.display = "";
    statusEl.innerHTML = `<span class="dot-loading"><span></span><span></span><span></span></span> 翻译中…`;
    altEl.style.display = "none";
    altEl.innerHTML = "";
  } else if (state.status && state.statusType === "error") {
    statusEl.style.display = "";
    statusEl.textContent = state.status;
    statusEl.classList.add("error");
    altEl.style.display = "none";
    altEl.innerHTML = "";
  } else if (state.loading && state.status) {
    statusEl.style.display = "";
    statusEl.textContent = state.status;
    statusEl.classList.remove("error");
    altEl.style.display = "none";
    altEl.innerHTML = "";
  } else {
    statusEl.innerHTML = "";
    statusEl.style.display = "none";
    if (state.alternatives.length > 0) {
      altEl.style.display = "";
      altEl.innerHTML = state.alternatives.map(a => `<span class="alt-tag">${escapeHtml(a)}</span>`).join("");
    } else {
      altEl.style.display = "none";
      altEl.innerHTML = "";
    }
  }
}

/* ── Actions ── */

async function startCapture() {
  if (state.loading) return;
  try {
    state.loading = true;
    await saveSettings();
    setCapturePreparing(true);
    document.activeElement?.blur?.();
    await waitForNextPaint();
    await invoke("begin_capture", { options: { fromLang: state.settings.fromLang, toLang: state.settings.toLang } });
  } catch (err) {
    setCapturePreparing(false);
    state.loading = false;
    state.status = String(err);
    state.statusType = "error";
    updateSides();
  }
}

async function translateText(side) {
  side = side === "right" ? "right" : "left";
  // Manual triggers (Enter/paste) must supersede any pending debounce, while
  // every new request immediately invalidates all older in-flight requests.
  invalidateTranslation();
  const isLeft = side !== "right";
  const text = (isLeft ? state.leftText : state.rightText).trim();
  if (!text) {
    state.textLoading = false;
    updateSides();
    return;
  }

  // 反向翻译（右侧输入）：源/目标语言互换。
  const fromLang = isLeft ? state.settings.fromLang : state.settings.toLang;
  const toLang = isLeft ? state.settings.toLang : state.settings.fromLang;
  if (toLang === "auto") {
    state.textLoading = false;
    updateSides();
    return;
  }

  const seq = translateSeq;
  const contextKey = translationContextKey(side);

  state.textLoading = true;
  state.status = "";
  state.statusType = "";
  state.alternatives = [];
  state.detectedLang = "";
  updateSides();

  // Validate LLM config
  if (state.settings.textTranslateEngine === "llm" && !state.settings.llmConfig.apiKey) {
    if (isCurrentTranslation(seq, side, contextKey)) {
      state.textLoading = false;
      state.status = "请先在设置中配置 API Key";
      state.statusType = "error";
      updateSides();
    }
    return;
  }

  try {
    await settingsSaveQueue;
    if (!isCurrentTranslation(seq, side, contextKey)) return;
    const r = await invoke("translate_text", {
      text,
      fromLang,
      toLang,
      sourceSide: side,
      requestId: seq
    });
    if (!isCurrentTranslation(seq, side, contextKey)) return;
    if (isLeft) state.rightText = r.translatedText;
    else state.leftText = r.translatedText;
    state.alternatives = r.alternatives || [];
    state.detectedLang = r.fromLangDetected;
  } catch (err) {
    if (!isCurrentTranslation(seq, side, contextKey)) return;
    state.status = String(err);
    state.statusType = "error";
  } finally {
    // Only the latest request controls the loading state / final render.
    if (isCurrentTranslation(seq, side, contextKey)) {
      state.textLoading = false;
      updateSides();
    }
  }
}

function speakInput() {
  const isLeft = state.activeSide !== "right";
  const text = (isLeft ? state.leftText : state.rightText).trim();
  if (!text) return;

  if (window.speechSynthesis.speaking) {
    window.speechSynthesis.cancel();
    state.ttsPlaying = false;
    updateSides();
    return;
  }

  const utt = new SpeechSynthesisUtterance(text);
  const fromLang = state.detectedLang || (isLeft ? state.settings.fromLang : state.settings.toLang);
  utt.lang = TTS_LANG_MAP[fromLang] || fromLang;
  utt.onend = () => { state.ttsPlaying = false; updateSides(); };
  utt.onerror = utt.onend;

  state.ttsPlaying = true;
  updateSides();
  window.speechSynthesis.speak(utt);
}

/* ── Hotkey recorder ── */

const shortcutRows = [
  ["shortcut-row", "hotkey", "截图翻译"],
  ["copy-shortcut-row", "copyHotkey", "截图复制"],
  ["popup-shortcut-row", "popupShortcut", "弹出窗口"],
];
let finishRecording = null;
let changingShortcut = false;

function shortcutMarkup([id, field, label]) {
  return `<div class="settings-row binding-row">
    <span class="settings-label">${label}</span>
    <button type="button" id="${id}" class="shortcut-row settings-shortcut" aria-label="录制${label}快捷键"></button>
    <button type="button" id="${id}-toggle" class="toggle" aria-label="启用${label}快捷键"></button>
  </div>`;
}

function refreshShortcutRows() {
  for (const [id, field] of shortcutRows) {
    const row = document.getElementById(id);
    const toggle = document.getElementById(id + "-toggle");
    const combo = state.settings[field];
    const enabled = Boolean(combo && state.settings[field + "Enabled"] !== false);
    row.innerHTML = (combo ? shortcutKeysHtml(combo) : "未设置") +
      `<span class="shortcut-hint">${combo && !enabled ? "已停用" : "点击设置"}</span>`;
    row.classList.toggle("is-off", !enabled);
    row.classList.remove("recording");
    toggle.classList.toggle("on", enabled);
    toggle.setAttribute("aria-pressed", String(enabled));
    toggle.disabled = !combo;
    toggle.title = !combo ? "请先录制快捷键" : enabled ? "停用，保留组合键" : "启用快捷键";
  }
}

async function showShortcutStatus(error = "") {
  const notice = document.getElementById("shortcut-notice");
  if (!notice) return;
  const warnings = await invoke("shortcut_status").catch(() => []);
  const message = [error, ...(warnings || [])].filter(Boolean).join("。");
  notice.textContent = message;
  notice.hidden = !message;
  if (message && !state.settingsOpen) {
    state.status = message;
    state.statusType = "error";
    updateSides();
  }
  if (state.settingsOpen) resizeForSettings();
}

async function changeShortcut(field, combo, enabled) {
  if (changingShortcut) return;
  changingShortcut = true;
  const key = field + "Enabled";
  const old = { [field]: state.settings[field], [key]: state.settings[key] };
  Object.assign(state.settings, { [field]: combo, [key]: enabled });
  let error = "";
  try {
    await saveSettings();
  } catch (err) {
    Object.assign(state.settings, old);
    error = String(err);
  } finally {
    changingShortcut = false;
    refreshShortcutRows();
    await showShortcutStatus(error);
  }
}

function bindShortcuts() {
  refreshShortcutRows();
  showShortcutStatus();
  for (const [id, field] of shortcutRows) {
    const row = document.getElementById(id);
    row.addEventListener("click", () => startHotkeyRecording(row, field));
    document.getElementById(id + "-toggle").addEventListener("click", () => {
      const combo = state.settings[field];
      if (!combo || state.hotkeyRecording || changingShortcut) return;
      changeShortcut(field, combo, state.settings[field + "Enabled"] === false);
    });
  }
}

function startHotkeyRecording(row, field) {
  if (state.hotkeyRecording || changingShortcut) return;
  state.hotkeyRecording = true;
  row.classList.add("recording");
  row.textContent = "按下组合键 · Esc 取消";
  const timer = setTimeout(cancel, 20000);
  const outside = e => { if (!row.contains(e.target)) cancel(); };
  function cancel() { finish(null); }
  function onKey(e) {
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape") return cancel();
    const combo = recordShortcut(e, isMac);
    if (!combo) return;
    if (!e.ctrlKey && !e.altKey && !e.metaKey && !/^F\d+$/.test(combo)) {
      row.textContent = isMac ? "请同时按 ⌘、⌥ 或 ⌃" : "请同时按 Ctrl 或 Alt";
      return;
    }
    finish(combo);
  }
  function finish(combo) {
    if (finishRecording !== finish) return;
    clearTimeout(timer);
    finishRecording = null;
    document.removeEventListener("keydown", onKey, true);
    document.removeEventListener("pointerdown", outside, true);
    window.removeEventListener("blur", cancel);
    state.hotkeyRecording = false;
    invoke("set_shortcut_recording", { active: false }).catch(() => {});
    if (combo) changeShortcut(field, combo, true);
    else refreshShortcutRows();
  }
  finishRecording = finish;
  document.addEventListener("keydown", onKey, true);
  document.addEventListener("pointerdown", outside, true);
  window.addEventListener("blur", cancel);
  invoke("set_shortcut_recording", { active: true }).catch(err => {
    cancel();
    showShortcutStatus(String(err));
  });
}

/* ── Overlay (unchanged) ── */

async function renderOverlay() {
  app.innerHTML = `<div class="overlay-root"><div id="overlay-stage"></div></div>`;
  window.addEventListener("keydown", e => { if (e.key === "Escape") invoke("close_overlay"); });
  try {
    state.overlay = await invoke("load_overlay_payload");
    if (state.overlay.closeOnOutsideClick) {
      document.querySelector(".overlay-root").addEventListener("click", () => invoke("close_overlay"));
    }
    const s = state.overlay.selection;
    const src = `data:image/jpeg;base64,${state.overlay.renderedImageBase64}`;
    const dpr = window.devicePixelRatio || 1;
    document.querySelector("#overlay-stage").innerHTML = `
      <img class="overlay-image" src="${src}" alt="translated"
           style="left:${s.x/dpr}px;top:${s.y/dpr}px;width:${s.width/dpr}px;height:${s.height/dpr}px;opacity:${state.overlay.overlayOpacity};" />`;
  } catch (err) { renderFatal(`覆盖层初始化失败: ${err}`); }
}

/* ── Boot ── */

document.addEventListener("keydown", e => {
  if (e.key === "Escape" && mode === "main" && !state.hotkeyRecording) {
    invoke?.("hide_window");
  }
});

window.addEventListener("focus", () => {
  if (mode === "main") {
    setCapturePreparing(false);
  }
});

async function boot() {
  if (mode === "main") {
    renderMain();
  } else if (app) {
    app.innerHTML = `<div class="overlay-root"><div class="capture-error-screen">正在初始化…</div></div>`;
  }
  await ensureTauriApi();
  await bindMainListeners();
  if (mode.startsWith("overlay")) { await renderOverlay(); return; }
  try {
    await loadSettings();
    // 两边不能同时为“自动检测”（反向翻译时目标语言需明确）。
    if (state.settings.fromLang === "auto" && state.settings.toLang === "auto") {
      state.settings.toLang = "zh-CHS";
      saveSettings().catch(() => {});
    }
  } catch (err) {
    console.error("load_settings failed, falling back to defaults", err);
    state.settings = defaultSettings();
    state.status = `设置加载失败，已使用默认配置: ${err instanceof Error ? err.message : String(err)}`;
    state.statusType = "error";
  }
  renderMain();
}

window.addEventListener("error", e => renderFatal(e.error?.message || e.message || "unknown"));
window.addEventListener("unhandledrejection", e => renderFatal(e.reason instanceof Error ? e.reason.message : String(e.reason)));
boot().catch(e => renderFatal(e instanceof Error ? e.message : String(e)));
