"use client";

import { cloneElement, isValidElement, useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { SecretInput } from "@/components/secret-input";
import { BrowserLoginPanel } from "@/components/browser-login-panel";

type Tab = "overview" | "apps" | "settings" | "logs" | "verification";
type Status = { authenticated: true; csrfToken: string; publicIp: string | null; login: { configured: boolean; valid: boolean | null; checkedAt: string | null }; lastRunAt: string | null; version: string };
type AppEntry = { id: string; name: string; enabled: boolean; trustedIps: string[]; updatedAt: string | null };
type Settings = { autoUpdate: boolean; allowManagedIpReplace: boolean; checkIntervalMinutes: number; loginCheckIntervalMinutes: number; pinnedIps: string[]; webhookEnabled: boolean; webhookConfigured: boolean; qrNotificationEnabled: boolean; botEnabled: boolean; botConfigured: boolean; botAllowedUsers: string[]; botNotificationChatId: string };
type NotificationLogin = { enabled: boolean; active: boolean; phase: "idle" | "waiting" | "verification" | "completed" | "stopped" | "unavailable"; expiresAt: number | null; lastSentAt: number | null; message: string };
type Log = { id: number; at: string; level: "info" | "warn" | "error"; event: string; message: string };
type VerifyFile = { name: string; content: string };
type DeleteTarget = { kind: "app" | "file" | "credentials"; id: string; name: string };

const nav: { key: Tab; label: string; icon: string }[] = [
  { key: "overview", label: "运行概览", icon: "grid" },
  { key: "apps", label: "应用管理", icon: "apps" },
  { key: "settings", label: "任务与通知", icon: "settings" },
  { key: "logs", label: "运行日志", icon: "logs" },
  { key: "verification", label: "域名验证", icon: "globe" },
];
const paths: Record<string, ReactNode> = {
  shield: <><path d="m12 3 8 3v6c0 5-4 8-8 10-4-2-8-5-8-10V6z" /><path d="m8 12 3 3 5-6" /></>,
  grid: <><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></>,
  key: <><circle cx="8" cy="9" r="5" /><path d="m12 13 8 8m-3-3 3-3m-6 0 3-3" /></>,
  apps: <><rect x="3" y="4" width="18" height="17" rx="3" /><path d="M3 10h18M8 7h.01M12 7h.01M8 14h3v3H8zM15 14h2M15 17h2" /></>,
  settings: <><path d="M4 7h16M4 17h16" /><circle cx="9" cy="7" r="3" /><circle cx="16" cy="17" r="3" /></>,
  logs: <><rect x="5" y="3" width="14" height="18" rx="2" /><path d="M9 8h6M9 12h6M9 16h4" /></>,
  globe: <><circle cx="12" cy="12" r="9" /><ellipse cx="12" cy="12" rx="4" ry="9" /><path d="M3 12h18" /></>,
  refresh: <><path d="M20 7v5h-5M4 17v-5h5" /><path d="M6 7a7 7 0 0 1 12-1l2 3M4 15l2 3a7 7 0 0 0 12-1" /></>,
  logout: <><path d="M10 4H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h5M10 12h11m-4-4 4 4-4 4" /></>,
  plus: <path d="M12 5v14M5 12h14" />,
  close: <path d="m6 6 12 12M18 6 6 18" />,
  check: <path d="m5 12 4 4L19 6" />,
  clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
  trash: <><path d="M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7" /></>,
  arrow: <path d="M5 12h14m-5-5 5 5-5 5" />,
  info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v6M12 7h.01" /></>,
};

function Icon({ name, className = "" }: { name: string; className?: string }) {
  return <svg className={`icon ${className}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name] ?? paths.info}</svg>;
}
function date(value: string | number | null | undefined) { if (value === null || value === undefined || value === "") return "暂无记录"; const parsed = new Date(value); return Number.isNaN(parsed.getTime()) ? "暂无记录" : parsed.toLocaleString("zh-CN", { hour12: false }); }
function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  const generatedId = useId();
  const control = isValidElement<{ id?: string; "aria-describedby"?: string }>(children) ? children : null;
  const id = control?.props.id ?? generatedId;
  const hintId = `${id}-hint`;
  const description = [control?.props["aria-describedby"], hint ? hintId : undefined].filter(Boolean).join(" ") || undefined;
  return <div className="field"><label className="field-label" htmlFor={id}>{label}</label>{control ? cloneElement(control, { id, "aria-describedby": description }) : children}{hint && <small id={hintId}>{hint}</small>}</div>;
}
function Toggle({ checked, onChange, title, hint, disabled = false }: { checked: boolean; onChange: (value: boolean) => void; title: string; hint?: string; disabled?: boolean }) { return <label className="toggle-field"><span><strong>{title}</strong>{hint && <small>{hint}</small>}</span><input className="toggle" type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} /></label>; }
function Empty({ title, text, icon = "apps" }: { title: string; text: string; icon?: string }) { return <div className="empty"><span className="empty-icon"><Icon name={icon} /></span><strong>{title}</strong><p>{text}</p></div>; }

export default function Home() {
  const [ready, setReady] = useState(false);
  const [initialized, setInitialized] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);
  const [tab, setTab] = useState<Tab>("overview");
  const [status, setStatus] = useState<Status | null>(null);
  const [apps, setApps] = useState<AppEntry[]>([]);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [notificationLogin, setNotificationLogin] = useState<NotificationLogin | null>(null);
  const [notificationError, setNotificationError] = useState("");
  const [logs, setLogs] = useState<Log[]>([]);
  const [files, setFiles] = useState<VerifyFile[]>([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState("");
  const [password, setPassword] = useState("");
  const [setupToken, setSetupToken] = useState("");
  const [newApp, setNewApp] = useState({ id: "", name: "" });
  const [showAppForm, setShowAppForm] = useState(false);
  const [editApp, setEditApp] = useState<AppEntry | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [webhook, setWebhook] = useState("");
  const [botId, setBotId] = useState("");
  const [botSecret, setBotSecret] = useState("");
  const [pinnedText, setPinnedText] = useState("");
  const [allowedUsersText, setAllowedUsersText] = useState("");
  const [verifyName, setVerifyName] = useState("");
  const [verifyContent, setVerifyContent] = useState("");
  const [passwordDialog, setPasswordDialog] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const csrf = useRef("");
  const epoch = useRef(0);
  const pendingAction = useRef(false);
  const notificationReadBusy = useRef(false);
  const notificationSequence = useRef(0);
  const loginSectionRef = useRef<HTMLElement>(null);
  const modalOpen = !!(deleteTarget || editApp || showAppForm || passwordDialog);

  const clearAuth = useCallback(() => {
    epoch.current += 1; csrf.current = "";
    setAuthenticated(false); setStatus(null); setApps([]); setLogs([]); setSettings(null); setFiles([]);
    setNotificationLogin(null); setNotificationError("");
    notificationReadBusy.current = false; notificationSequence.current += 1;
    setPassword(""); setSetupToken(""); setWebhook(""); setBotId(""); setBotSecret("");
    setPasswordDialog(false); setCurrentPassword(""); setNewPassword(""); setDeleteTarget(null); setEditApp(null); setShowAppForm(false);
  }, []);

  const api = useCallback(async <T,>(path: string, method = "GET", body?: unknown, publicRequest = false): Promise<T> => {
    const requestEpoch = epoch.current;
    const headers: Record<string, string> = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (method !== "GET" && !publicRequest && csrf.current) headers["X-CSRF-Token"] = csrf.current;
    const response = await fetch(`/api${path}`, { method, headers, credentials: "same-origin", cache: "no-store", body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await response.text();
    let payload: unknown;
    try { payload = raw ? JSON.parse(raw) : {}; } catch { throw new Error("服务器返回了无法识别的响应，请稍后重试。"); }
    if (!response.ok) {
      if (response.status === 401 && !publicRequest && epoch.current === requestEpoch) clearAuth();
      const serverError = payload && typeof payload === "object" && "error" in payload && typeof payload.error === "string" ? payload.error : "操作未完成，请稍后重试。";
      throw new Error(serverError);
    }
    return payload as T;
  }, [clearAuth]);

  const refreshNotification = useCallback(async () => {
    if (notificationReadBusy.current) return;
    notificationReadBusy.current = true;
    const current = epoch.current;
    const sequence = ++notificationSequence.current;
    try {
      const result = await api<{ notificationLogin: NotificationLogin }>("/state");
      if (epoch.current !== current || notificationSequence.current !== sequence) return;
      setNotificationLogin(result.notificationLogin); setNotificationError("");
    } catch {
      if (epoch.current === current && notificationSequence.current === sequence) setNotificationError("暂时无法读取群二维码登录状态，请稍后重试。");
    } finally {
      if (notificationSequence.current === sequence) notificationReadBusy.current = false;
    }
  }, [api]);

  const refresh = useCallback(async (full = true) => {
    const current = epoch.current;
    const next = await api<Status>("/status");
    if (epoch.current !== current) return;
    csrf.current = next.csrfToken; setStatus(next); setAuthenticated(true);
    const notificationRefresh = refreshNotification();
    if (!full) { await notificationRefresh; return; }
    const [appResult, settingResult, logResult, fileResult] = await Promise.all([
      api<{ apps: AppEntry[] }>("/apps"), api<Settings>("/settings"), api<{ logs: Log[] }>("/logs"), api<{ files: VerifyFile[] }>("/verification"),
    ]);
    if (epoch.current !== current) return;
    setApps(appResult.apps); setSettings(settingResult); setLogs(logResult.logs); setFiles(fileResult.files);
    setPinnedText(settingResult.pinnedIps.join("\n")); setAllowedUsersText(settingResult.botAllowedUsers.join("\n"));
    await notificationRefresh;
  }, [api, refreshNotification]);

  useEffect(() => {
    let mounted = true;
    void (async () => {
      try {
        const bootstrap = await api<{ initialized: boolean }>("/bootstrap", "GET", undefined, true);
        if (!mounted) return;
        setInitialized(bootstrap.initialized);
        if (bootstrap.initialized) { try { await refresh(); } catch { /* 未登录时展示登录表单。 */ } }
      } catch (reason) { if (mounted) setError(reason instanceof Error ? reason.message : "暂时无法连接服务。"); }
      finally { if (mounted) setReady(true); }
    })();
    return () => { mounted = false; };
  }, [api, refresh]);

  useEffect(() => {
    if (!authenticated) return;
    const timer = setInterval(() => { if (!pendingAction.current) void refresh(false).catch(() => {}); }, 30000);
    return () => clearInterval(timer);
  }, [authenticated, refresh]);

  useEffect(() => {
    if (!authenticated || !notificationLogin?.active) return;
    const timer = setInterval(() => { void refreshNotification(); }, 5000);
    return () => clearInterval(timer);
  }, [authenticated, notificationLogin?.active, refreshNotification]);

  useEffect(() => {
    if (authenticated && notificationLogin?.phase === "completed") void refresh(false).catch(() => {});
  }, [authenticated, notificationLogin?.phase, refresh]);

  useEffect(() => { if (!notice) return; const timer = setTimeout(() => setNotice(""), 7000); return () => clearTimeout(timer); }, [notice]);
  useEffect(() => {
    if (!modalOpen) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusable = () => Array.from(document.querySelectorAll<HTMLElement>(".modal input:not([disabled]), .modal button:not([disabled]), .modal textarea:not([disabled]), .modal [tabindex='0']"));
    const timer = setTimeout(() => {
      const input = document.querySelector<HTMLInputElement>(".modal input:not([disabled])");
      (input ?? focusable()[0])?.focus();
    }, 0);
    const trap = (event: KeyboardEvent) => {
      if (event.key !== "Tab") return;
      const elements = focusable();
      const first = elements[0], last = elements.at(-1);
      if (!first || !last) { event.preventDefault(); return; }
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    document.addEventListener("keydown", trap);
    return () => { clearTimeout(timer); document.removeEventListener("keydown", trap); document.body.style.overflow = previousOverflow; previous?.focus(); };
  }, [modalOpen]);
  useEffect(() => {
    if (!deleteTarget && !editApp && !showAppForm && !passwordDialog) return;
    const key = (event: KeyboardEvent) => { if (event.key === "Escape" && !pendingAction.current) { setDeleteTarget(null); setEditApp(null); setShowAppForm(false); setPasswordDialog(false); } };
    document.addEventListener("keydown", key); return () => document.removeEventListener("keydown", key);
  }, [deleteTarget, editApp, showAppForm, passwordDialog]);

  async function action(name: string, task: () => Promise<void>, message?: string, update = true) {
    if (pendingAction.current) return;
    pendingAction.current = true; setBusy(name); setError(""); setNotice("");
    try { await task(); if (update) await refresh(); if (message) setNotice(message); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "操作未完成，请重试。"); }
    finally { pendingAction.current = false; setBusy(""); }
  }
  async function submitAuth(event: FormEvent) {
    event.preventDefault();
    const isSetup = !initialized;
    await action("auth", async () => {
      await api(isSetup ? "/setup" : "/login", "POST", isSetup ? { password, setupToken } : { password }, true);
      setPassword(""); setSetupToken(""); setInitialized(true);
    }, isSetup ? "初始化完成，请使用刚设置的管理密码登录。" : undefined, !isSetup);
  }
  async function logout() { await action("logout", async () => { await api("/logout", "POST"); clearAuth(); }, "已退出登录。", false); }
  async function submitSettings(event: FormEvent) {
    event.preventDefault(); if (!settings) return;
    const split = (text: string) => text.split(/[\s,;]+/).map((value) => value.trim()).filter(Boolean);
    const { webhookConfigured: _webhookConfigured, botConfigured: _botConfigured, ...values } = settings;
    await action("settings", async () => {
      await api("/settings", "PUT", { ...values, pinnedIps: split(pinnedText), botAllowedUsers: split(allowedUsersText), ...(webhook.trim() ? { webhookUrl: webhook.trim() } : {}), ...(botId.trim() ? { botId: botId.trim() } : {}), ...(botSecret.trim() ? { botSecret: botSecret.trim() } : {}) });
      setWebhook(""); setBotId(""); setBotSecret("");
    }, "任务与通知设置已保存。");
  }
  async function removeTarget() {
    if (!deleteTarget) return;
    const target = deleteTarget;
    const path = target.kind === "app" ? `/apps/${encodeURIComponent(target.id)}` : target.kind === "file" ? `/verification/${encodeURIComponent(target.id)}` : "/credentials";
    await action("delete", async () => { await api(path, "DELETE"); setDeleteTarget(null); }, target.kind === "credentials" ? "企微登录凭据已清除。" : "已删除。");
  }

  async function resendLoginQr() {
    if (!notificationLogin?.enabled || notificationLogin.active || notificationLogin.phase === "verification" || !status?.login.configured || status.login.valid !== false) return;
    const current = epoch.current;
    await action("resend-login-qr", async () => {
      try {
        const result = await api<{ notificationLogin: NotificationLogin }>("/notifications/login-qr/resend", "POST", {});
        if (epoch.current !== current) return;
        notificationSequence.current += 1; notificationReadBusy.current = false;
        setNotificationLogin(result.notificationLogin); setNotificationError("");
      } catch {
        if (epoch.current === current) throw new Error("无法推送登录二维码，请检查 Webhook 和浏览器服务后重试。");
      }
    }, undefined, false);
  }

  function focusOverviewLogin() {
    const section = loginSectionRef.current;
    section?.scrollIntoView({ block: "start" });
    section?.focus({ preventScroll: true });
  }

  const loginText = !status?.login.configured ? "尚未登录" : status.login.valid === true ? "登录有效" : status.login.valid === false ? "需要重新登录" : "等待检查";
  const enabledApps = apps.filter((app) => app.enabled).length;

  if (!ready) return <main className="loading-screen"><span className="brand-mark"><Icon name="shield" /></span><div className="spinner" /><p>正在连接企微 IP 助手…</p></main>;

  if (!authenticated) return <main className="auth-shell">
    <div className="auth-intro"><div className="brand"><span className="brand-mark"><Icon name="shield" /></span><div><strong>企微 IP 助手</strong><small>WeCom IP Helper</small></div></div><div className="auth-copy"><span className="eyebrow">由你掌控的可信 IP 管理</span><h1>网络会变，<br />连接保持有序。</h1><p>检测公网 IP，管理企微应用，<br />将日常维护留给自己的服务器。</p><div className="auth-proof"><Icon name="shield" /><span>本地管理 · 凭据加密保存 · 无第三方页面脚本</span></div></div><span className="auth-foot">为自己的团队，自主部署。</span></div>
    <div className="auth-content"><section className="auth-card"><span className="eyebrow">{initialized ? "欢迎回来" : "首次使用"}</span><h2>{initialized ? "登录管理后台" : "设置你的管理后台"}</h2><p>{initialized ? "使用本机设置的管理密码继续。" : "请从服务端日志或数据目录取得初始化令牌。"}</p>
      {error && <div role="alert" className="banner error"><Icon name="info" /><span>{error}</span></div>}
      {notice && <div role="status" className="banner success"><Icon name="check" /><span>{notice}</span></div>}
      <form onSubmit={submitAuth}>
        {!initialized && <Field label="初始化令牌" hint="令牌只用于首次设置，避免其他内网用户抢先初始化。"><SecretInput visibilityLabel="初始化令牌" autoComplete="off" value={setupToken} onChange={(e) => setSetupToken(e.target.value)} required maxLength={256} /></Field>}
        <Field label="管理密码" hint={!initialized ? "至少 12 个字符，请使用独立的长密码。" : undefined}><SecretInput visibilityLabel="管理密码" autoComplete={initialized ? "current-password" : "new-password"} value={password} onChange={(e) => setPassword(e.target.value)} minLength={initialized ? undefined : 12} maxLength={256} required autoFocus={initialized} /></Field>
        <button className="button primary full" disabled={!!busy} type="submit">{busy === "auth" ? "正在验证…" : initialized ? "登录" : "完成设置"}<Icon name="arrow" /></button>
      </form><p className="auth-note"><Icon name="info" />这是助手的管理密码，与企业微信登录相互独立。</p>
    </section></div>
  </main>;

  return <div className="workspace">
    <aside className="sidebar"><div className="brand"><span className="brand-mark"><Icon name="shield" /></span><div><strong>企微 IP 助手</strong><small>WeCom IP Helper</small></div></div><span className="nav-caption">管理控制台</span><nav aria-label="主导航">{nav.map((item) => <button key={item.key} className={`nav-item ${tab === item.key ? "active" : ""}`} onClick={() => { setTab(item.key); setError(""); }} aria-current={tab === item.key ? "page" : undefined}><Icon name={item.icon} /><span>{item.label}</span>{tab === item.key && <i />}</button>)}</nav><div className="sidebar-bottom"><div className="local-note"><span className="status-dot" /><span>自己的服务器，自己的数据</span></div><small>{status?.version ? `版本 ${status.version}` : "Next.js 16"}</small></div></aside>
    <div className="main-shell"><header className="topbar"><span className="breadcrumb">管理控制台 <span>/</span> <strong>{nav.find((item) => item.key === tab)?.label}</strong></span><div className="topbar-actions"><button className="text-button" onClick={() => setPasswordDialog(true)} disabled={!!busy}>修改密码</button><span className="divider" /><button className="text-button" onClick={() => void logout()} disabled={!!busy}><Icon name="logout" />退出登录</button></div></header>
      <main className="main-content"><div className="page-heading"><div><span className="eyebrow">WECOM IP HELPER</span><h1>{nav.find((item) => item.key === tab)?.label}</h1><p>{{ overview: "查看公网 IP、企业微信登录与应用运行状态。", apps: "只维护你明确添加并启用的应用。", settings: "按需安排检查，及时接收运行通知。", logs: "查看最近的任务结果与运行事件。", verification: "为企业微信可信域名提供验证文件。" }[tab]}</p></div><button className="button secondary" disabled={!!busy} onClick={() => void action("refresh", async () => {}, "状态已刷新。", true)}><Icon name="refresh" className={busy === "refresh" ? "spinning" : ""} />刷新</button></div>
        {error && <div role="alert" className="banner error"><Icon name="info" /><span>{error}</span><button className="icon-button" aria-label="关闭错误提示" onClick={() => setError("")}><Icon name="close" /></button></div>}
        {notice && <div role="status" className="banner success"><Icon name="check" /><span>{notice}</span><button className="icon-button" aria-label="关闭提示" onClick={() => setNotice("")}><Icon name="close" /></button></div>}

        {tab === "overview" && <>
          <section className="stats-grid">
            <article className="stat-card"><span className="stat-icon blue"><Icon name="globe" /></span><span className="stat-label">当前公网 IPv4</span><strong className="mono">{status?.publicIp ?? "等待检测"}</strong><small>由多个 HTTPS 查询源交叉确认</small></article>
            <article className="stat-card">
              <span className={`stat-icon ${status?.login.valid ? "green" : "amber"}`}><Icon name="key" /></span><span className="stat-label">企业微信登录</span><strong>{loginText}</strong><small>上次检查：{date(status?.login.checkedAt)}</small>
              <div className="stat-card-actions"><button className="button secondary" disabled={!!busy || !status?.login.configured} onClick={() => void action("check-login", async () => { await api("/login/check", "POST"); }, "登录状态已检查。")}>{busy === "check-login" ? "正在检查…" : "检查登录状态"}</button><button className="text-button danger-text" disabled={!!busy || !status?.login.configured} onClick={() => setDeleteTarget({ kind: "credentials", id: "", name: "企微登录凭据" })}>清除凭据</button></div>
            </article>
            <article className="stat-card"><span className="stat-icon violet"><Icon name="apps" /></span><span className="stat-label">已启用应用</span><strong>{enabledApps}<em> / {apps.length}</em></strong><small>仅更新启用应用的可信 IP</small></article>
          </section>
          <section ref={loginSectionRef} id="wecom-login" tabIndex={-1} aria-label="企业微信登录">
            <BrowserLoginPanel api={api} onImported={() => refresh()} notificationPending={notificationLogin?.active} />
            {notificationLogin?.enabled && <div className={`banner ${notificationLogin.phase === "unavailable" || notificationError ? "error" : "info"}`} role="status"><Icon name="info" /><span>{notificationError || notificationLogin.message || "已启用登录失效二维码通知。"}{notificationLogin.lastSentAt !== null && <><br /><small>上次推送：{date(notificationLogin.lastSentAt)}</small></>}{notificationLogin.active && notificationLogin.expiresAt !== null && <><br /><small>本轮等待截止：{date(notificationLogin.expiresAt)}</small></>}<br /><button className="text-button blue-text" disabled={!!busy || notificationLogin.active || notificationLogin.phase === "verification" || !status?.login.configured || status.login.valid !== false} onClick={() => void resendLoginQr()}>{busy === "resend-login-qr" ? "正在推送…" : "重新推送登录二维码"}</button></span></div>}
            {notificationError && settings?.qrNotificationEnabled && !notificationLogin?.enabled && <div className="banner error" role="alert"><Icon name="info" /><span>{notificationError}</span></div>}
          </section>
          {!settings?.allowManagedIpReplace && <div className="banner info"><Icon name="info" /><span>更新前，请在“任务与通知”中填写要保留的固定出口 IP，并确认由助手维护完整白名单。</span><button className="text-button blue-text" onClick={() => setTab("settings")}>前往设置<Icon name="arrow" /></button></div>}<section className="panel task-panel"><div className="panel-heading"><div><h2>可信 IP 更新</h2><p>IP 发生变化时，将最新地址同步到已启用的企微应用。</p></div><span className={`badge ${settings?.autoUpdate ? "positive" : "neutral"}`}><span className="status-dot" />{settings?.autoUpdate ? "自动检查已开启" : "自动检查已关闭"}</span></div><div className="task-details"><div><span>IP 检查间隔</span><strong>{settings?.checkIntervalMinutes ?? "—"} 分钟</strong></div><div><span>登录检查间隔</span><strong>{settings?.loginCheckIntervalMinutes ?? "—"} 分钟</strong></div><div><span>上次更新任务</span><strong>{date(status?.lastRunAt)}</strong></div></div><div className="panel-footer"><span><Icon name="info" />手动检查会重新检测 IP，并更新需要变更的应用。</span><button className="button primary" disabled={!!busy || !settings?.allowManagedIpReplace} onClick={() => void action("run", async () => { const result = await api<{ message?: string }>("/run", "POST", {}); if (result.message) setNotice(result.message); })}><Icon name="refresh" className={busy === "run" ? "spinning" : ""} />{busy === "run" ? "正在检查…" : "立即检查并更新"}</button></div></section>
          <div className="overview-columns"><section className="panel"><div className="panel-heading"><h2>开始使用</h2><span className="muted">三步完成配置</span></div><div className="steps">{[{ n: 1, title: "登录企业微信", text: "在上方完整浏览器窗口中扫码并完成验证", done: status?.login.valid === true, target: "overview" as Tab }, { n: 2, title: "添加需要维护的应用", text: "手动填写，或从企微后台同步应用列表", done: enabledApps > 0, target: "apps" as Tab }, { n: 3, title: "开启定时检查", text: "配置检查间隔与通知方式", done: settings?.autoUpdate, target: "settings" as Tab }].map((step) => <button className="step" key={step.n} aria-controls={step.target === "overview" ? "wecom-login" : undefined} onClick={() => step.target === "overview" ? focusOverviewLogin() : setTab(step.target)}><span className={`step-num ${step.done ? "done" : ""}`}>{step.done ? <Icon name="check" /> : step.n}</span><span><strong>{step.title}</strong><small>{step.text}</small></span><Icon name="arrow" /></button>)}</div></section><section className="panel"><div className="panel-heading"><h2>最近事件</h2><button className="text-button blue-text" onClick={() => setTab("logs")}>查看全部<Icon name="arrow" /></button></div>{logs.length ? <div className="event-list">{logs.slice(0, 4).map((log) => <div className="event" key={log.id}><span className={`event-dot ${log.level}`} /><div><p>{log.message}</p><small>{date(log.at)}</small></div></div>)}</div> : <Empty title="还没有运行记录" text="完成配置后，任务结果会显示在这里。" icon="clock" />}</section></div>
        </>}

        {tab === "apps" && <section className="panel"><div className="panel-heading"><div><h2>企微应用 <span className="count">{apps.length}</span></h2><p>这里填写的是管理后台应用 ID，不是 AgentID。</p></div><div className="button-row"><button className="button secondary" disabled={!!busy || !status?.login.configured} onClick={() => void action("sync", async () => { await api("/apps/sync", "POST"); }, "应用列表已同步。新应用默认不启用，请核对后开启。")}><Icon name="refresh" />从企微同步</button><button className="button primary" disabled={!!busy} onClick={() => { setNewApp({ id: "", name: "" }); setShowAppForm(true); }}><Icon name="plus" />添加应用</button></div></div>{apps.length ? <div className="table-scroll"><table><thead><tr><th>应用</th><th>可信 IP</th><th>最近更新</th><th>启用</th><th className="align-right">操作</th></tr></thead><tbody>{apps.map((app) => <tr key={app.id}><td><div className="app-cell"><span className="app-avatar"><Icon name="apps" /></span><span><strong>{app.name || "未命名应用"}</strong><small className="mono">{app.id}</small></span></div></td><td>{app.trustedIps.length ? <div className="ip-tags">{app.trustedIps.map((ip) => <span className="ip-tag mono" key={ip}>{ip}</span>)}</div> : <span className="muted">尚未更新</span>}</td><td className="nowrap muted">{date(app.updatedAt)}</td><td><input aria-label={`启用 ${app.name || app.id}`} type="checkbox" className="toggle" checked={app.enabled} disabled={!!busy} onChange={(event) => void action("toggle-app", async () => { await api(`/apps/${encodeURIComponent(app.id)}`, "PATCH", { name: app.name, enabled: event.target.checked }); })} /></td><td><div className="button-row justify-end"><button className="text-button blue-text" disabled={!!busy} onClick={() => setEditApp({ ...app })}>编辑</button><button className="icon-button danger-text" disabled={!!busy} aria-label={`删除应用 ${app.name || app.id}`} onClick={() => setDeleteTarget({ kind: "app", id: app.id, name: app.name || app.id })}><Icon name="trash" /></button></div></td></tr>)}</tbody></table></div> : <Empty title="还没有添加应用" text="先登录企业微信，再同步应用列表；也可以手动填写应用 ID。" />}</section>}

        {tab === "settings" && settings && <form className="settings-form" onSubmit={submitSettings}><section className="panel"><div className="panel-heading"><div><h2>自动检查</h2><p>定时检测公网 IP；地址变化时更新已启用应用。</p></div><Icon name="clock" /></div><div className="panel-body"><Toggle checked={settings.autoUpdate} onChange={(value) => setSettings({ ...settings, autoUpdate: value })} title="开启自动检查" hint="关闭后仍可在运行概览中手动执行。" /><div className="form-grid"><Field label="公网 IP 检查间隔（分钟）"><input type="number" min={1} max={1440} required value={settings.checkIntervalMinutes} onChange={(e) => setSettings({ ...settings, checkIntervalMinutes: Number(e.target.value) })} /></Field><Field label="登录检查间隔（分钟）"><input type="number" min={1} max={1440} required value={settings.loginCheckIntervalMinutes} onChange={(e) => setSettings({ ...settings, loginCheckIntervalMinutes: Number(e.target.value) })} /></Field></div><Field label="额外保留的可信 IPv4" hint="每行一个。助手在写入当前公网 IP 时，也会保留这里明确配置的固定出口地址。"><textarea rows={3} value={pinnedText} onChange={(e) => setPinnedText(e.target.value)} placeholder="如需保留其他固定出口，在这里填写" spellCheck={false} maxLength={4096} /></Field><Toggle checked={settings.allowManagedIpReplace} onChange={(value) => setSettings({ ...settings, allowManagedIpReplace: value })} title="确认由助手维护完整可信 IP 列表" hint="本工具会替换所选应用的完整可信 IP 列表，请先把其他固定出口填入“额外保留的可信 IPv4”。保存确认后，才允许手动或自动更新。" /><div className="inline-note"><Icon name="info" /><span>机器人指令不是必需功能。如仅需接收通知，可以只配置 Webhook。</span></div></div></section><section className="panel"><div className="panel-heading"><div><h2>群机器人 Webhook 通知</h2><p>接收 IP 更新与登录异常通知。</p></div><span className={`badge ${settings.webhookConfigured ? "positive" : "neutral"}`}>{settings.webhookConfigured ? "已配置凭据" : "未配置凭据"}</span></div><div className="panel-body"><Toggle checked={settings.webhookEnabled} onChange={(value) => setSettings({ ...settings, webhookEnabled: value, qrNotificationEnabled: value && settings.qrNotificationEnabled })} title="开启 Webhook 通知" hint="发送状态信息；登录二维码需单独开启，不发送 Cookie 或密码。" /><Toggle checked={settings.qrNotificationEnabled ?? false} disabled={!settings.webhookEnabled} onChange={(value) => setSettings({ ...settings, qrNotificationEnabled: value })} title="登录失效时推送登录二维码" hint="发送到此 Webhook 绑定的群；未扫码时约 4 分钟换码，本轮最多 15 分钟。扫码后继续手机确认或短信验证。" /><Field label="Webhook 地址" hint={settings.webhookConfigured ? "已保存的地址不回显。留空保持原值，填写新值可替换。" : "填写企业微信群机器人的 HTTPS Webhook 地址。"}><SecretInput visibilityLabel="Webhook 地址" autoComplete="off" value={webhook} onChange={(e) => setWebhook(e.target.value)} placeholder={settings.webhookConfigured ? "已保存，留空不修改" : "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=…"} maxLength={2048} /></Field></div></section><section className="panel"><div className="panel-heading"><div><h2>企微机器人指令（可选）</h2><p>仅允许指定成员执行查询和更新指令。</p></div><span className={`badge ${settings.botConfigured ? "positive" : "neutral"}`}>{settings.botConfigured ? "已配置凭据" : "未配置凭据"}</span></div><div className="panel-body"><Toggle checked={settings.botEnabled} onChange={(value) => setSettings({ ...settings, botEnabled: value })} title="开启机器人指令" hint="必须填写成员白名单与固定通知会话，未配置则不启用。" /><div className="form-grid"><Field label="Bot ID" hint="留空保持已保存值。"><SecretInput visibilityLabel="Bot ID" autoComplete="off" value={botId} onChange={(e) => setBotId(e.target.value)} maxLength={256} /></Field><Field label="Bot Secret" hint="只写入，不回显。留空保持已保存值。"><SecretInput visibilityLabel="Bot Secret" autoComplete="off" value={botSecret} onChange={(e) => setBotSecret(e.target.value)} maxLength={1024} /></Field></div><Field label="允许执行指令的成员 UserID" hint="每行一个 UserID。名单为空时，不允许任何人执行指令。"><textarea rows={3} value={allowedUsersText} onChange={(e) => setAllowedUsersText(e.target.value)} maxLength={8192} spellCheck={false} /></Field><Field label="固定通知会话 ID" hint="通知目标只由管理员在此配置，不会随收到的消息变化。"><input value={settings.botNotificationChatId} onChange={(e) => setSettings({ ...settings, botNotificationChatId: e.target.value })} maxLength={256} /></Field></div></section><div className="save-bar"><span><Icon name="shield" />敏感凭据只写入服务端，不回显。</span><button className="button primary" type="submit" disabled={!!busy}>{busy === "settings" ? "正在保存…" : "保存设置"}</button></div></form>}

        {tab === "logs" && <section className="panel"><div className="panel-heading"><div><h2>最近运行日志</h2><p>仅记录状态与任务结果，不显示原始凭据或上游响应。</p></div><span className="badge neutral">{logs.length} 条</span></div>{logs.length ? <div className="table-scroll"><table className="log-table"><thead><tr><th>时间</th><th>级别</th><th>事件</th><th>说明</th></tr></thead><tbody>{logs.map((log) => <tr key={log.id}><td className="mono nowrap">{date(log.at)}</td><td><span className={`badge ${log.level === "error" ? "negative" : log.level === "warn" ? "warning" : "neutral"}`}>{{ info: "信息", warn: "警告", error: "错误" }[log.level]}</span></td><td className="mono">{log.event}</td><td>{log.message}</td></tr>)}</tbody></table></div> : <Empty title="暂无运行日志" text="执行检查或修改配置后，可在这里查看记录。" icon="logs" />}</section>}

        {tab === "verification" && <><div className="banner info"><Icon name="info" /><span>验证文件会通过网站根路径公开访问。只填写企业微信提供的验证文件名与内容，不要在这里上传敏感数据。</span></div><div className="verification-grid"><section className="panel"><div className="panel-heading"><h2>添加验证文件</h2></div><form className="panel-body" onSubmit={(event) => { event.preventDefault(); void action("verification", async () => { await api("/verification", "PUT", { name: verifyName.trim(), content: verifyContent }); setVerifyName(""); setVerifyContent(""); }, "验证文件已保存。"); }}><Field label="文件名" hint="例如 WW_verify_xxxxxxxx.txt，只允许规范的验证文件名。"><input value={verifyName} onChange={(e) => setVerifyName(e.target.value)} placeholder="WW_verify_xxxxxxxx.txt" maxLength={128} required spellCheck={false} /></Field><Field label="文件内容"><textarea value={verifyContent} onChange={(e) => setVerifyContent(e.target.value)} rows={5} maxLength={4096} required spellCheck={false} /></Field><button className="button primary" type="submit" disabled={!!busy}>保存验证文件</button></form></section><section className="panel"><div className="panel-heading"><h2>已保存文件 <span className="count">{files.length}</span></h2></div>{files.length ? <div className="file-list">{files.map((file) => <div className="verify-file" key={file.name}><Icon name="logs" /><div><strong className="mono">{file.name}</strong><small>访问路径：/{file.name}</small></div><button className="icon-button danger-text" aria-label={`删除验证文件 ${file.name}`} disabled={!!busy} onClick={() => setDeleteTarget({ kind: "file", id: file.name, name: file.name })}><Icon name="trash" /></button></div>)}</div> : <Empty title="还没有验证文件" text="完成配置后，在企业微信后台申请校验域名。" icon="globe" />}</section></div></>}
        <footer className="page-footer"><Icon name="shield" /><span>管理后台请仅向受信任的内网或 VPN 开放。</span></footer>
      </main>
    </div>

    {(showAppForm || editApp) && <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) { setShowAppForm(false); setEditApp(null); } }}><section className="modal" role="dialog" aria-modal="true" aria-labelledby="app-dialog-title"><div className="modal-heading"><h2 id="app-dialog-title">{editApp ? "编辑应用" : "添加企微应用"}</h2><button className="icon-button" disabled={!!busy} aria-label="关闭" onClick={() => { setShowAppForm(false); setEditApp(null); }}><Icon name="close" /></button></div>{error && <div role="alert" className="banner error"><Icon name="info" /><span>{error}</span></div>}<form onSubmit={(event) => { event.preventDefault(); void action("save-app", async () => { if (editApp) { await api(`/apps/${encodeURIComponent(editApp.id)}`, "PATCH", { name: editApp.name, enabled: editApp.enabled }); } else { await api("/apps", "POST", { ...newApp, enabled: false }); } setShowAppForm(false); setEditApp(null); }, "应用已保存。请核对并开启需要维护的应用。"); }}><Field label="应用名称"><input autoFocus value={editApp?.name ?? newApp.name} onChange={(e) => editApp ? setEditApp({ ...editApp, name: e.target.value }) : setNewApp({ ...newApp, name: e.target.value })} maxLength={100} required /></Field><Field label="管理后台应用 ID" hint="从企微管理后台应用详情的地址栏取得，不是 AgentID。"><input value={editApp?.id ?? newApp.id} onChange={(e) => setNewApp({ ...newApp, id: e.target.value })} disabled={!!editApp} maxLength={32} inputMode="numeric" pattern="[0-9]+" required /></Field>{editApp && <Toggle checked={editApp.enabled} onChange={(value) => setEditApp({ ...editApp, enabled: value })} title="启用可信 IP 维护" />}<div className="modal-actions"><button className="button secondary" type="button" disabled={!!busy} onClick={() => { setShowAppForm(false); setEditApp(null); }}>取消</button><button className="button primary" disabled={!!busy} type="submit">{busy === "save-app" ? "正在保存…" : "保存"}</button></div></form></section></div>}

    {deleteTarget && <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) setDeleteTarget(null); }}><section className="modal small-modal" role="dialog" aria-modal="true" aria-labelledby="delete-dialog-title"><div className="modal-heading"><h2 id="delete-dialog-title">{deleteTarget.kind === "credentials" ? "清除企微登录凭据？" : "确认删除？"}</h2><button className="icon-button" aria-label="关闭" disabled={!!busy} onClick={() => setDeleteTarget(null)}><Icon name="close" /></button></div>{error && <div role="alert" className="banner error"><Icon name="info" /><span>{error}</span></div>}<p className="delete-description">{deleteTarget.kind === "app" ? <>将从助手中移除“{deleteTarget.name}”，不会删除企业微信中的应用。</> : deleteTarget.kind === "file" ? <>删除后，验证文件“{deleteTarget.name}”将无法通过网站访问。</> : "清除后将停止使用当前企微登录态，更新可信 IP 前需要重新登录。"}</p><div className="modal-actions"><button className="button secondary" disabled={!!busy} onClick={() => setDeleteTarget(null)}>取消</button><button className="button danger" disabled={!!busy} onClick={() => void removeTarget()}>{busy === "delete" ? "正在处理…" : "确认删除"}</button></div></section></div>}

    {passwordDialog && <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) { setPasswordDialog(false); setCurrentPassword(""); setNewPassword(""); } }}><section className="modal" role="dialog" aria-modal="true" aria-labelledby="password-dialog-title"><div className="modal-heading"><h2 id="password-dialog-title">修改管理密码</h2><button className="icon-button" aria-label="关闭" disabled={!!busy} onClick={() => { setPasswordDialog(false); setCurrentPassword(""); setNewPassword(""); }}><Icon name="close" /></button></div><p className="modal-description">修改后，所有管理会话将退出，需要使用新密码重新登录。</p>{error && <div role="alert" className="banner error"><Icon name="info" /><span>{error}</span></div>}<form onSubmit={(event) => { event.preventDefault(); void action("password", async () => { await api("/password", "POST", { currentPassword, newPassword }); clearAuth(); }, "密码已修改，请重新登录。", false); }}><Field label="当前密码"><SecretInput visibilityLabel="当前密码" autoComplete="current-password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} required maxLength={256} /></Field><Field label="新密码" hint="至少 12 个字符。"><SecretInput visibilityLabel="新密码" autoComplete="new-password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} minLength={12} maxLength={256} required /></Field><div className="modal-actions"><button className="button secondary" type="button" disabled={!!busy} onClick={() => { setPasswordDialog(false); setCurrentPassword(""); setNewPassword(""); }}>取消</button><button className="button primary" type="submit" disabled={!!busy}>更新密码</button></div></form></section></div>}
  </div>;
}
