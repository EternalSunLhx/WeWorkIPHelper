"use client";

import { useCallback, useEffect, useId, useRef, useState, type PointerEvent as ReactPointerEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { SecretInput } from "./secret-input";

export interface BrowserJob {
  id: string;
  width: number;
  height: number;
  expiresAt: number;
  status: "waiting" | "success" | "expired" | "cancelled";
  stage?: "awaiting_login" | "verifying" | "verification_rejected" | "verification_unavailable" | "verification_busy" | "credential_invalid" | "saved";
  message?: string;
}
type Api = <T>(path: string, method?: string, body?: unknown, publicRequest?: boolean) => Promise<T>;
type BrowserInput =
  | { kind: "click"; x: number; y: number }
  | { kind: "text"; text: string }
  | { kind: "key"; key: string }
  | { kind: "scroll"; deltaY: number; deltaX: number }
  | { kind: "pointer"; action: "down" | "move" | "up"; x: number; y: number };
type Props = { api: Api; onImported: () => Promise<unknown> | void; notificationPending?: boolean };
type PointerState = { pointerId: number; x: number; y: number; lastMove: number };
const MAX_PENDING_INPUTS = 24;
const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
const LOGIN_STAGE_TITLES = {
  awaiting_login: "等待完成企业微信登录",
  verifying: "正在验证登录",
  verification_rejected: "登录尚未通过验证",
  verification_unavailable: "暂时无法验证登录",
  verification_busy: "登录验证正在进行",
  credential_invalid: "登录凭据尚不完整",
  saved: "登录已保存",
} as const;
const REMOTE_KEYS = new Set(["Tab", "Shift+Tab", "Enter", "Backspace", "Delete", "Control+A", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"]);

function CloseIcon() {
  return <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>;
}

/** The browser runs on the server. No Cookie or worker control key enters this component. */
export function BrowserLoginPanel({ api, onImported, notificationPending }: Props) {
  const [available, setAvailable] = useState<boolean | null>(null);
  const [job, setJob] = useState<BrowserJob | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [imageUrl, setImageUrl] = useState("");
  const [text, setText] = useState("");
  const [textSending, setTextSending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [zoom, setZoom] = useState(100);
  const [keyboardActive, setKeyboardActive] = useState(false);
  const [manualVerifying, setManualVerifying] = useState(false);
  const [groupLoginPending, setGroupLoginPending] = useState(false);
  const pendingNotification = notificationPending ?? groupLoginPending;
  const apiRef = useRef(api);
  const importedRef = useRef(onImported);
  apiRef.current = api;
  importedRef.current = onImported;
  const mounted = useRef(false);
  const epoch = useRef(0);
  const jobRef = useRef<BrowserJob | null>(null);
  const urlRef = useRef("");
  const abortRef = useRef<AbortController | null>(null);
  const startBusy = useRef(false);
  const manualVerificationBusy = useRef(false);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const queuedInputs = useRef(0);
  const pointer = useRef<PointerState | null>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const keyboardRef = useRef<HTMLTextAreaElement>(null);
  const keyboardActiveRef = useRef(false);
  const keyboardEpoch = useRef(0);
  const composing = useRef(false);
  const compositionEpoch = useRef(0);
  const compositionFlush = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dialogRef = useRef<HTMLElement>(null);
  const textId = useId();
  const titleId = useId();
  const descriptionId = useId();
  const keyboardHintId = useId();

  const clearImage = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    urlRef.current = "";
    if (mounted.current) setImageUrl("");
  }, []);
  const invalidate = useCallback(() => {
    const current = jobRef.current;
    epoch.current += 1;
    jobRef.current = null;
    pointer.current = null;
    keyboardActiveRef.current = false;
    keyboardEpoch.current += 1;
    composing.current = false;
    if (compositionFlush.current) clearTimeout(compositionFlush.current);
    compositionFlush.current = null;
    if (keyboardRef.current) keyboardRef.current.value = "";
    queue.current = Promise.resolve();
    queuedInputs.current = 0;
    manualVerificationBusy.current = false;
    clearImage();
    if (mounted.current) {
      setJob(null); setOpen(false); setText(""); setTextSending(false); setZoom(100); setKeyboardActive(false); setManualVerifying(false); setGroupLoginPending(false);
    }
    return current;
  }, [clearImage]);
  const closeSession = useCallback(async () => {
    const current = invalidate();
    if (!current) return;
    try { await apiRef.current(`/browser-login/${encodeURIComponent(current.id)}`, "DELETE"); }
    catch { /* The worker also expires abandoned sessions. Never retain a cancelled image. */ }
  }, [invalidate]);

  async function verifyCurrentSession() {
    const current = jobRef.current;
    if (!open || !current || current.status !== "waiting" || manualVerificationBusy.current) return;
    const generation = epoch.current;
    manualVerificationBusy.current = true;
    setManualVerifying(true); setError("");
    try {
      const next = await apiRef.current<BrowserJob>(`/browser-login/${encodeURIComponent(current.id)}/poll`, "POST", {});
      if (!mounted.current || generation !== epoch.current || jobRef.current?.id !== current.id) return;
      await receiveJob(next, generation);
    } catch (reason) {
      if (mounted.current && generation === epoch.current && jobRef.current?.id === current.id) {
        setError(reason instanceof Error ? reason.message : "本次登录验证未完成，请稍后重试。");
      }
    } finally {
      if (mounted.current && generation === epoch.current) {
        manualVerificationBusy.current = false;
        setManualVerifying(false);
      }
    }
  }

  useEffect(() => {
    mounted.current = true;
    const generation = epoch.current;
    void apiRef.current<{ available: boolean; active: BrowserJob | null; notificationPending?: boolean }>("/browser-login").then((result) => {
      if (!mounted.current || generation !== epoch.current) return;
      setAvailable(result.available);
      setGroupLoginPending(result.notificationPending === true);
      if (result.active?.status === "waiting") { jobRef.current = result.active; setJob(result.active); }
    }).catch((reason) => {
      if (mounted.current && generation === epoch.current) {
        setAvailable(false);
        setError(reason instanceof Error ? reason.message : "无法读取浏览器服务状态。");
      }
    });
    return () => {
      mounted.current = false;
      const current = invalidate();
      if (current) void apiRef.current(`/browser-login/${encodeURIComponent(current.id)}`, "DELETE").catch(() => {});
    };
  }, [invalidate]);

  const receiveJob = useCallback(async (next: BrowserJob, generation: number) => {
    if (!mounted.current || generation !== epoch.current) return;
    if (next.status === "waiting") { jobRef.current = next; setJob(next); return; }
    invalidate();
    if (next.status === "success") {
      setNotice("企业微信登录验证通过，凭据已自动加密保存。");
      const finishedGeneration = epoch.current;
      try { await importedRef.current(); }
      catch { if (mounted.current && finishedGeneration === epoch.current) setError("登录已保存，请刷新管理页面确认最新状态。"); }
    } else if (next.status === "expired") {
      setError("本次浏览器登录已过期，请重新开启。");
    } else {
      setNotice("浏览器登录已取消。");
    }
  }, [invalidate]);

  async function startSession() {
    if (startBusy.current || available !== true) return;
    startBusy.current = true; setBusy(true); setError(""); setNotice("");
    const generation = epoch.current;
    try {
      const current = jobRef.current;
      const next = current?.status === "waiting" && !pendingNotification
        ? await apiRef.current<BrowserJob>(`/browser-login/${encodeURIComponent(current.id)}/poll`, "POST", {})
        : await apiRef.current<BrowserJob>("/browser-login", "POST", {});
      if (!mounted.current || generation !== epoch.current) {
        if (next.status === "waiting") void apiRef.current(`/browser-login/${encodeURIComponent(next.id)}`, "DELETE").catch(() => {});
        return;
      }
      if (next.status !== "waiting") { await receiveJob(next, generation); return; }
      jobRef.current = next; setJob(next); setText(""); setZoom(100); setOpen(true); setGroupLoginPending(false);
    } catch (reason) {
      if (mounted.current && generation === epoch.current) setError(pendingNotification ? "无法继续群二维码登录，请稍后重试。" : reason instanceof Error ? reason.message : "无法开启浏览器登录。");
    } finally {
      startBusy.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  useEffect(() => {
    if (!open || !job?.id) return;
    const id = job.id;
    const generation = epoch.current;
    let stopped = false;
    let screenshotTimer: ReturnType<typeof setTimeout> | undefined;
    let statusTimer: ReturnType<typeof setTimeout> | undefined;
    let failedSnapshots = 0;
    const active = () => !stopped && mounted.current && generation === epoch.current && jobRef.current?.id === id;
    const snapshot = async () => {
      if (!active()) return;
      const controller = new AbortController();
      abortRef.current = controller;
      try {
        const response = await fetch(`/api/browser-login/${encodeURIComponent(id)}/screenshot`, {
          credentials: "same-origin", cache: "no-store", signal: controller.signal,
          headers: { Accept: "image/jpeg" },
        });
        if (response.status === 401) {
          await apiRef.current("/status"); // Delegate expired-session handling to the parent API client.
          throw new Error("管理会话已失效，请重新登录。");
        }
        if (!response.ok || !response.headers.get("content-type")?.toLowerCase().startsWith("image/jpeg")) {
          throw new Error("无法取得浏览器画面，请重新开启登录。");
        }
        const image = await response.blob();
        if (image.size > MAX_SNAPSHOT_BYTES) throw new Error("浏览器画面过大，请重新开启登录。");
        if (!active()) return;
        failedSnapshots = 0;
        const nextUrl = URL.createObjectURL(image);
        const previous = urlRef.current;
        urlRef.current = nextUrl; setImageUrl(nextUrl);
        if (previous) URL.revokeObjectURL(previous);
      } catch (reason) {
        if (!active() || controller.signal.aborted) return;
        failedSnapshots += 1;
        // A successful status poll can close the worker before the last JPEG completes.
        if (failedSnapshots < 3) {
          screenshotTimer = setTimeout(() => { void snapshot(); }, 1200);
          return;
        }
        setError(reason instanceof Error ? reason.message : "浏览器画面暂时不可用。");
        void closeSession();
        return;
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
      }
      if (active()) screenshotTimer = setTimeout(() => { void snapshot(); }, 1100);
    };
    const poll = async () => {
      if (!active()) return;
      try {
        const next = await apiRef.current<BrowserJob>(`/browser-login/${encodeURIComponent(id)}/poll`, "POST", {});
        await receiveJob(next, generation);
      } catch (reason) {
        if (!active()) return;
        setError(reason instanceof Error ? reason.message : "浏览器登录状态查询失败。");
        void closeSession();
        return;
      }
      if (active()) statusTimer = setTimeout(() => { void poll(); }, 3000);
    };
    void snapshot(); void poll();
    return () => {
      stopped = true;
      if (screenshotTimer) clearTimeout(screenshotTimer);
      if (statusTimer) clearTimeout(statusTimer);
      abortRef.current?.abort();
    };
  }, [open, job?.id, closeSession, receiveJob]);

  const sendInput = useCallback((input: BrowserInput): Promise<boolean> => {
    const current = jobRef.current;
    const generation = epoch.current;
    if (!current || current.status !== "waiting") return Promise.resolve(false);
    const releasesPointer = input.kind === "pointer" && input.action === "up";
    if (input.kind === "pointer" && input.action === "move" && queuedInputs.current > 6) return Promise.resolve(false);
    // Keep one slot for releasing the single active pointer; normal input cannot consume it.
    if (queuedInputs.current >= MAX_PENDING_INPUTS - (releasesPointer ? 0 : 1)) {
      if (releasesPointer) {
        setError("远程操作排队过多，本次浏览器登录已取消，请重新开启。");
        void closeSession();
      } else if (input.kind === "text" || input.kind === "key") {
        setError("远程输入繁忙，部分操作未发送。请等待画面更新后核对并重试。");
      }
      return Promise.resolve(false);
    }
    queuedInputs.current += 1;
    const request = queue.current.then(async () => {
      if (!mounted.current || generation !== epoch.current || jobRef.current?.id !== current.id) return false;
      await apiRef.current(`/browser-login/${encodeURIComponent(current.id)}/input`, "POST", input);
      return true;
    }).catch((reason) => {
      if (mounted.current && generation === epoch.current) setError(reason instanceof Error ? reason.message : "操作未发送，请重试。");
      return false;
    }).finally(() => { if (generation === epoch.current) queuedInputs.current -= 1; });
    queue.current = request.then(() => undefined);
    return request;
  }, [closeSession]);

  const releaseKeyboard = useCallback((focusStage = false) => {
    keyboardActiveRef.current = false;
    keyboardEpoch.current += 1;
    composing.current = false;
    if (compositionFlush.current) clearTimeout(compositionFlush.current);
    compositionFlush.current = null;
    const proxy = keyboardRef.current;
    if (proxy) {
      proxy.value = "";
      // Finish native IME events while forwarding is disabled, before another target can be focused.
      if (document.activeElement === proxy) proxy.blur();
    }
    if (mounted.current) setKeyboardActive(false);
    if (focusStage) stageRef.current?.focus({ preventScroll: true });
  }, []);

  const focusKeyboard = useCallback(() => {
    if (!jobRef.current || jobRef.current.status !== "waiting") return;
    // A new click changes the remote target; never commit an unfinished local IME candidate there.
    releaseKeyboard();
    keyboardActiveRef.current = true;
    setKeyboardActive(true);
    keyboardRef.current?.focus({ preventScroll: true });
  }, [releaseKeyboard]);

  const keyboardInput = useCallback((input: BrowserInput) => {
    const generation = epoch.current;
    void sendInput(input).then((sent) => {
      if (!sent && mounted.current && generation === epoch.current) {
        setError((current) => current || "部分键盘输入未发送，请核对远程画面后重新输入；系统不会自动重发验证码。");
        releaseKeyboard(true);
      }
    });
  }, [releaseKeyboard, sendInput]);

  const flushKeyboardText = useCallback((leavingProxy = false) => {
    const input = keyboardRef.current;
    if (!input) return false;
    if (compositionFlush.current) clearTimeout(compositionFlush.current);
    compositionFlush.current = null;
    if (composing.current) return false;
    const value = input.value;
    input.value = "";
    if (!value) return true;
    if (!keyboardActiveRef.current || (!leavingProxy && document.activeElement !== input)) return false;
    if (value.length > 1024 || value.includes("\0")) {
      setError("一次最多输入 1024 个字符，请缩短后重试。");
      releaseKeyboard(true);
      return false;
    }
    keyboardInput({ kind: "text", text: value });
    return true;
  }, [keyboardInput, releaseKeyboard]);

  function directKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if (!keyboardActiveRef.current) return;
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) {
      // IME owns its candidate keys, including Escape; do not let them close the login modal.
      event.stopPropagation();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault(); event.stopPropagation(); flushKeyboardText(); releaseKeyboard(true); return;
    }
    const altGraph = event.getModifierState("AltGraph");
    if ((event.ctrlKey || event.metaKey) && !altGraph) {
      if (event.key.toLowerCase() === "a") {
        event.preventDefault(); event.stopPropagation();
        if (flushKeyboardText()) keyboardInput({ kind: "key", key: "Control+A" });
      }
      // Explicit paste is handled by onPaste. Browser/system shortcuts remain local.
      return;
    }
    if (event.altKey && !altGraph) return;
    const key = event.key === "Tab" && event.shiftKey ? "Shift+Tab" : event.key;
    if (REMOTE_KEYS.has(key)) {
      event.preventDefault(); event.stopPropagation();
      if (flushKeyboardText()) keyboardInput({ kind: "key", key });
    }
    // Printable input stays native in the proxy, then onInput forwards it once.
  }

  const releasePointer = useCallback((point?: { x: number; y: number }, pointerId?: number) => {
    const held = pointer.current;
    if (!held || (pointerId !== undefined && held.pointerId !== pointerId)) return;
    // Clear first: releasePointerCapture can dispatch lostpointercapture synchronously.
    pointer.current = null;
    const stage = stageRef.current;
    try { if (stage?.hasPointerCapture(held.pointerId)) stage.releasePointerCapture(held.pointerId); }
    catch { /* Capture may already have been lost when the browser/window blurred. */ }
    void sendInput({ kind: "pointer", action: "up", ...(point ?? { x: held.x, y: held.y }) });
  }, [sendInput]);

  const coordinates = useCallback((clientX: number, clientY: number) => {
    const rect = imageRef.current?.getBoundingClientRect();
    const current = jobRef.current;
    if (!rect || !current || rect.width <= 0 || rect.height <= 0) return null;
    const width = Number.isFinite(current.width) && current.width > 0 ? current.width : 1280;
    const height = Number.isFinite(current.height) && current.height > 0 ? current.height : 800;
    return {
      x: Math.max(0, Math.min(width - 1, Math.round((clientX - rect.left) * width / rect.width))),
      y: Math.max(0, Math.min(height - 1, Math.round((clientY - rect.top) * height / rect.height))),
    };
  }, []);

  function pointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !imageUrl || pointer.current) return;
    const point = coordinates(event.clientX, event.clientY);
    if (!point) return;
    event.preventDefault();
    // A completed IME commit belongs to the old target and must precede its focus-changing click.
    if (!composing.current && !flushKeyboardText()) return;
    if (queuedInputs.current >= MAX_PENDING_INPUTS - 1) {
      setError("远程操作繁忙，本次点击未发送。请等待画面更新后重新点击目标输入框。");
      releaseKeyboard(true);
      return;
    }
    focusKeyboard();
    event.currentTarget.setPointerCapture(event.pointerId);
    pointer.current = { pointerId: event.pointerId, ...point, lastMove: performance.now() };
    const generation = epoch.current;
    void sendInput({ kind: "pointer", action: "down", ...point }).then((sent) => {
      if (!sent && mounted.current && generation === epoch.current) {
        setError((current) => `${current ? `${current} ` : ""}远程点击未能确认，为避免输入到错误位置，本次登录已取消，请重新开启。`);
        // Invalidate dependent keyboard input before its next queued request can run.
        void closeSession();
      }
    });
  }
  function pointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const held = pointer.current;
    if (!held || held.pointerId !== event.pointerId) return;
    const point = coordinates(event.clientX, event.clientY);
    if (!point) return;
    held.x = point.x; held.y = point.y;
    if (performance.now() - held.lastMove < 60) return;
    held.lastMove = performance.now();
    void sendInput({ kind: "pointer", action: "move", ...point });
  }
  function pointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    const held = pointer.current;
    if (!held || held.pointerId !== event.pointerId) return;
    releasePointer(coordinates(event.clientX, event.clientY) ?? undefined, event.pointerId);
  }

  useEffect(() => {
    if (!open) return;
    const onBlur = () => { releasePointer(); releaseKeyboard(); };
    const onVisibilityChange = () => { if (document.hidden) { releasePointer(); releaseKeyboard(); } };
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [open, releasePointer, releaseKeyboard]);

  useEffect(() => {
    if (!open) return;
    const stage = stageRef.current;
    if (!stage) return;
    let lastScroll = 0;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      if (performance.now() - lastScroll < 60) return;
      lastScroll = performance.now();
      const factor = event.deltaMode === 1 ? 20 : event.deltaMode === 2 ? 600 : 1;
      void sendInput({ kind: "scroll", deltaX: Math.max(-1200, Math.min(1200, Math.round(event.deltaX * factor))), deltaY: Math.max(-1200, Math.min(1200, Math.round(event.deltaY * factor))) });
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [open, sendInput]);

  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const timer = setTimeout(() => dialogRef.current?.querySelector<HTMLElement>("button")?.focus(), 0);
    const onKey = (event: KeyboardEvent) => {
      // React and native document handlers may run in either order; the proxy owns its keys.
      if (event.defaultPrevented || event.target === keyboardRef.current) return;
      if (event.key === "Escape") { event.preventDefault(); void closeSession(); return; }
      if (event.key !== "Tab") return;
      const items = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>("button:not([disabled]),input:not([disabled]),textarea:not([disabled]),select:not([disabled]),[tabindex='0']") ?? []).filter((item) => item.tabIndex >= 0);
      if (!items.length) return;
      const first = items[0], last = items[items.length - 1];
      if (event.shiftKey && (document.activeElement === first || !dialogRef.current?.contains(document.activeElement))) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      clearTimeout(timer); document.removeEventListener("keydown", onKey);
      if (previous?.isConnected) previous.focus();
    };
  }, [open, closeSession]);

  async function sendText() {
    if (!text || textSending) return;
    const value = text;
    const generation = epoch.current;
    setTextSending(true);
    const sent = await sendInput({ kind: "text", text: value });
    if (mounted.current && generation === epoch.current) {
      setTextSending(false);
      if (sent) setText((current) => current === value ? "" : current);
    }
  }

  return <>
    <section className="panel remote-login-panel">
      <div className="panel-heading"><div><h2>完整浏览器登录</h2><p>在群晖上的独立浏览器完成扫码和手机号验证，登录态自动导入。</p></div><span className={`badge ${available ? "positive" : "neutral"}`}>{available === null ? "正在检查服务" : available ? "浏览器服务已配置" : "浏览器服务未启用"}</span></div>
      <div className="panel-body remote-login-intro">
        <div><p>网页显示企业微信官方登录页面。用手机扫码；如果出现手机号、短信或图形验证，由你在窗口中完成，助手验证通过后自动加密保存 Cookie。</p><small>这是一次性的远程登录窗口，不读取你电脑默认浏览器的资料，也不会跳过企业微信验证。</small></div>
        <button className="button primary" type="button" disabled={available !== true || busy} onClick={() => void startSession()}>{busy ? "正在开启…" : pendingNotification ? "继续群二维码登录" : job?.status === "waiting" ? "继续浏览器登录" : "开启浏览器登录"}</button>
      </div>
      {available === false && <div className="panel-footer"><span>请先启动配套的 office-weworkiphelper-browser 服务，恢复后即可在此完成登录。</span></div>}
      {error && !open && <div className="remote-card-message banner error" role="alert">{error}</div>}
      {notice && <div className="remote-card-message banner success" role="status">{notice}</div>}
    </section>
    {open && job && <div className="modal-backdrop remote-browser-backdrop">
      <section ref={dialogRef} className="modal remote-browser-modal" role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={descriptionId}>
        <div className="modal-heading"><div><h2 id={titleId}>企业微信完整浏览器登录</h2><p id={descriptionId} className="remote-browser-description">只操作官方登录页面。扫码、短信和图形验证均由你本人完成；验证并保存登录态后，窗口自动关闭。</p></div><button type="button" className="icon-button" aria-label="取消并关闭浏览器登录" onClick={() => void closeSession()}><CloseIcon /></button></div>
        {error && <div className="banner error" role="alert">{error}</div>}
        <div className={`remote-browser-status${job.stage === "verification_rejected" || job.stage === "verification_unavailable" || job.stage === "credential_invalid" ? " needs-attention" : ""}`}>
          <div role="status" aria-live="polite" aria-atomic="true"><strong>{manualVerifying ? "正在验证登录" : LOGIN_STAGE_TITLES[job.stage ?? "awaiting_login"]}</strong><p>{manualVerifying ? "正在检查当前登录状态，请稍候。" : job.message || "请在下方官方页面完成登录，系统会自动验证并保存。"}</p></div>
          <button className="button secondary" type="button" disabled={manualVerifying} aria-busy={manualVerifying} onClick={() => void verifyCurrentSession()}>{manualVerifying ? "正在验证…" : "我已完成登录，重新验证"}</button>
        </div>
        <div className="remote-browser-toolbar"><span id={keyboardHintId}>{keyboardActive ? "键盘已连接：直接输入、粘贴，Tab 切换；按 Esc 释放键盘。" : "点击远程输入框后直接打字或粘贴；拖动操作滑块，滚轮滚动页面。"}</span><label>画面大小 <select aria-label="远程画面大小" value={zoom} onChange={(event) => setZoom(Number(event.target.value))}><option value={100}>适应宽度</option><option value={150}>放大 150%</option><option value={200}>放大 200%</option></select></label></div>
        <div className="remote-browser-viewport">
          <div ref={stageRef} className={`remote-browser-stage${keyboardActive ? " keyboard-active" : ""}`} style={{ width: `${zoom}%`, aspectRatio: `${job.width || 1280} / ${job.height || 800}` }} tabIndex={0} role="group" aria-label="企业微信远程登录画面，点击输入框后可直接打字或粘贴，按 Esc 释放键盘" aria-describedby={keyboardHintId} onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp} onPointerCancel={(event) => releasePointer(undefined, event.pointerId)} onLostPointerCapture={(event) => releasePointer(undefined, event.pointerId)} onKeyDown={(event) => {
            if (event.target !== event.currentTarget) return;
            if (event.key === "Enter" || event.key === " ") { event.preventDefault(); event.stopPropagation(); focusKeyboard(); }
          }}>
            <textarea ref={keyboardRef} className="remote-keyboard-proxy" tabIndex={-1} aria-label="远程浏览器键盘输入" aria-describedby={keyboardHintId} defaultValue="" autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} inputMode="text" onKeyDown={directKeyDown} onInput={(event) => {
              if (!composing.current && !(event.nativeEvent as InputEvent).isComposing) flushKeyboardText();
            }} onCompositionStart={() => {
              composing.current = true; compositionEpoch.current = keyboardEpoch.current;
              if (compositionFlush.current) clearTimeout(compositionFlush.current);
              compositionFlush.current = null;
            }} onCompositionEnd={() => {
              composing.current = false;
              if (compositionEpoch.current !== keyboardEpoch.current || !keyboardActiveRef.current) { if (keyboardRef.current) keyboardRef.current.value = ""; return; }
              const generation = keyboardEpoch.current;
              // Some engines dispatch final input before compositionend, others after it.
              compositionFlush.current = setTimeout(() => { if (generation === keyboardEpoch.current) flushKeyboardText(); }, 0);
            }} onPaste={(event) => {
              if (!keyboardActiveRef.current) return;
              event.preventDefault(); event.stopPropagation();
              if (composing.current) { setError("请先确认或取消中文输入法候选文字，再粘贴。"); return; }
              const value = event.clipboardData.getData("text/plain");
              if (!value) return;
              if (value.length > 1024 || value.includes("\0")) { setError("一次最多粘贴 1024 个字符，请缩短后重试。"); return; }
              // Preserve a committed IME result whose final flush is still pending before the paste.
              if (flushKeyboardText()) keyboardInput({ kind: "text", text: value });
            }} onBlur={() => {
              if (!composing.current) flushKeyboardText(true);
              releaseKeyboard();
            }} />
            {imageUrl ? <img ref={imageRef} src={imageUrl} alt="企业微信官方登录页面实时画面" draggable={false} /> : <div className="remote-browser-loading" role="status"><div className="spinner" /><span>正在载入登录画面…</span></div>}
          </div>
        </div>
        <form className="remote-browser-text" onSubmit={(event) => { event.preventDefault(); void sendText(); }}>
          <div className="field"><label className="field-label" htmlFor={textId}>备用文字输入</label><SecretInput id={textId} visibilityLabel="备用远程输入内容" value={text} onChange={(event) => setText(event.target.value)} maxLength={1024} autoComplete="off" spellCheck={false} aria-describedby={`${textId}-hint`} /><small id={`${textId}-hint`}>通常点中远程输入框后直接打字或粘贴即可。此处仅作备用：发送到远程当前输入框，发送成功后清空。</small></div>
          <button className="button primary" type="submit" disabled={!text || textSending}>{textSending ? "正在发送…" : "发送到当前输入框"}</button>
        </form>
        <div className="remote-browser-footer"><small>本次窗口最多保留 15 分钟，关闭或离开后将取消；失去页面心跳约 90 秒后也会自动结束。</small><div className="button-row"><button className="button secondary" type="button" disabled={textSending} title="向远程页面发送 Esc；键盘上的 Esc 用于释放远程控制" onClick={() => void sendInput({ kind: "key", key: "Escape" })}>发送 Esc</button><button className="button secondary" type="button" onClick={() => void closeSession()}>取消登录</button></div></div>
      </section>
    </div>}
  </>;
}
