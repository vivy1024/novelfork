/**
 * 工作流嵌入式 draw.io 编辑器（支持 Runtime draw.io 会话双向协同 + 同源 iframe 兜底）。
 *
 * 协议与并发安全要点：
 * - draw.io embed 模式（`proto=json`）下发往 iframe 的消息必须是 JSON 字符串；
 * - 收到 `configure` 回配置（关掉云同步/更新检查/外链字体/统计，保留图形库 `libraries: true`）；
 * - 收到 `init` 后发 `{ action: "load", xml, autosave: true }`；
 * - 进入编辑模式时冻结初始 XML 快照与会话连接依赖（不因父组件重渲染覆写远端会话）；
 * - Runtime 会话同步走单飞串行队列（`inFlightSyncRef`），409 绝不强行覆盖本地手绘修改，
 *   改为提示并由作者决定是否载入远端版本；
 * - 向上游上报 `onDirtyChange`，离开/切换方案或 Tab 前可安全保护未转回修改。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, ArrowLeft, CheckCircle2, FileCode2, GitCompare, RefreshCw, Sparkles } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { WorkflowExplanationText, WorkflowGraphRecipe } from "../../../engine/workflows/workflow-graph.js";
import {
  drawioXmlToWorkflowConversion,
  workflowRecipeToDrawioXml,
  type DrawioUnrecognizedSuggestion,
} from "../../../engine/workflows/workflow-drawio-codec.js";
import type { WorkflowRecipeLedgerClientView } from "../../workflows/workflow-api";
import type { WorkflowProposalResponse } from "./workflow-proposal-review";

export interface WorkflowDrawioEditorProps {
  /** 进入 draw.io 时冻结的工作流快照。 */
  readonly recipe: WorkflowGraphRecipe;
  /** `/api/books/:bookId` */
  readonly apiBase: string;
  readonly expectedRevision: number;
  readonly isUnsavedNew: boolean;
  readonly narratorId?: string;
  readonly dark?: boolean;
  readonly onDirtyChange?: (dirty: boolean) => void;
  readonly onBackToCanvas: () => void;
  readonly onReload?: () => void;
  readonly onApplied: (saved: WorkflowGraphRecipe, ledger: WorkflowRecipeLedgerClientView, outcome: "applied" | "unchanged") => void;
  readonly onApplyLocal: (nextRecipe: WorkflowGraphRecipe, suggestions: readonly DrawioUnrecognizedSuggestion[]) => void;
  readonly onProposalCreated: (payload: {
    readonly proposal?: WorkflowProposalResponse["proposal"];
    readonly note?: string;
  }) => void;
}

type EditorPhase = "probing" | "missing" | "loading" | "ready" | "timeout" | "encode-error";
type SessionSyncStatus = "local" | "connecting" | "synced" | "saving" | "conflict";

const DRAWIO_INIT_TIMEOUT_MS = 10_000;
const DRAWIO_AUTOSAVE_DEBOUNCE_MS = 600;
const DRAWIO_ENTRY_PATH = "/drawio/index.html";

function buildDrawioEmbedConfig(dark: boolean) {
  return {
    enableSync: false,
    googleAppId: "",
    enableGoogle: false,
    enableMicrosoft: false,
    enableDropbox: false,
    enableOneDrive: false,
    enableGapi: false,
    enableGraph: false,
    update: false,
    checkUpdate: false,
    defaultFonts: "",
    enableUsageStats: false,
    libraries: true,
    // 深色模式省略 background，交由 draw.io 原生 dark=1 主题绘制暗底，避免闪白。
    ...(dark ? {} : { background: "#ffffff" }),
    grid: true,
    noSaveBtn: true,
    noExitBtn: true,
  };
}

function buildDrawioIframeUrl(dark: boolean): string {
  const params = new URLSearchParams({
    embed: "1",
    proto: "json",
    configure: "1",
    spin: "0",
    noSaveBtn: "1",
    noExitBtn: "1",
    saveAndExit: "0",
    libraries: "1",
    lang: "zh",
  });
  if (dark) params.set("dark", "1");
  return `${DRAWIO_ENTRY_PATH}?${params.toString()}`;
}

export function WorkflowDrawioEditor({
  recipe,
  apiBase,
  expectedRevision,
  isUnsavedNew,
  narratorId,
  dark = false,
  onDirtyChange,
  onBackToCanvas,
  onReload,
  onApplied,
  onApplyLocal,
  onProposalCreated,
}: WorkflowDrawioEditorProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  // 冻结本轮进入 draw.io 时的初始编码结果，防止父组件重渲染冲掉正在编辑的画布。
  const encoded = useMemo(() => workflowRecipeToDrawioXml(recipe), [recipe.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const initialXmlRef = useRef(encoded.ok ? encoded.xml : "");
  const recipeRef = useRef(recipe);
  recipeRef.current = recipe;
  const darkRef = useRef(dark);
  darkRef.current = dark;
  const recipeNameRef = useRef(recipe.name);
  recipeNameRef.current = recipe.name;

  const [phase, setPhase] = useState<EditorPhase>(encoded.ok ? "probing" : "encode-error");
  const [probeSeq, setProbeSeq] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [confirmExit, setConfirmExit] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{
    message: string;
    explanation?: WorkflowExplanationText;
    suggestPropose?: boolean;
    conflict?: boolean;
  } | null>(null);
  const [syncStatus, setSyncStatus] = useState<SessionSyncStatus>(narratorId && !isUnsavedNew ? "connecting" : "local");
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [remotePendingXml, setRemotePendingXml] = useState<{ revision: number; xml: string } | null>(null);
  const [showXmlFallback, setShowXmlFallback] = useState(false);
  const [manualXml, setManualXml] = useState(initialXmlRef.current);

  const latestXmlRef = useRef(initialXmlRef.current);
  const sessionIdRef = useRef<string | null>(null);
  const sessionRevisionRef = useRef(0);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingXmlRef = useRef<string | null>(null);
  const inFlightSyncRef = useRef<Promise<void> | null>(null);
  const mountedRef = useRef(true);
  const initReceivedRef = useRef(false);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    };
  }, []);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const postToIframe = useCallback((command: Record<string, unknown>) => {
    const frame = iframeRef.current;
    if (!frame?.contentWindow || typeof window === "undefined") return;
    frame.contentWindow.postMessage(JSON.stringify(command), window.location.origin);
  }, []);

  // 探测 draw.io 静态资源是否就绪
  useEffect(() => {
    if (!encoded.ok) {
      setPhase("encode-error");
      return;
    }
    if (showXmlFallback) return;
    let cancelled = false;
    initReceivedRef.current = false;
    setPhase("probing");
    const controller = new AbortController();
    void fetch(DRAWIO_ENTRY_PATH, { method: "HEAD", credentials: "same-origin", signal: controller.signal })
      .then((res) => {
        if (cancelled) return;
        setPhase(res.ok ? "loading" : "missing");
      })
      .catch(() => {
        if (cancelled) return;
        setPhase("missing");
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [encoded.ok, probeSeq, showXmlFallback]);

  // loading 超时兜底：10 秒内未收到 init 视为不可用
  useEffect(() => {
    if (phase !== "loading" || showXmlFallback) return;
    const timer = setTimeout(() => {
      if (!initReceivedRef.current && mountedRef.current) {
        setPhase("timeout");
      }
    }, DRAWIO_INIT_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [phase, showXmlFallback]);

  // 连接或复用 Runtime draw.io 会话（仅在已持久化方案 + 有 narratorId 时启用；绝不随重渲染盲目覆盖远端）
  useEffect(() => {
    if (!encoded.ok || !narratorId || isUnsavedNew) {
      setSyncStatus("local");
      return;
    }
    let cancelled = false;
    const sessionTitle = `工作流 · ${recipeNameRef.current} [${recipe.id}]`;
    const base = `/api/narrators/${encodeURIComponent(narratorId)}/drawio-sessions`;
    setSyncStatus("connecting");

    const connectSession = async () => {
      try {
        const listRes = await fetch(base, { credentials: "same-origin" });
        if (!listRes.ok) throw new Error(`HTTP ${listRes.status}`);
        const listBody = (await listRes.json()) as { sessions?: Array<{ id: string; title: string }> };
        const existing = listBody.sessions?.find((s) => s.title.endsWith(`[${recipe.id}]`));
        if (!existing) {
          const createRes = await fetch(base, {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ title: sessionTitle, xml: initialXmlRef.current }),
          });
          if (!createRes.ok) throw new Error(`HTTP ${createRes.status}`);
          const created = (await createRes.json()) as { id: string; revision: number };
          if (cancelled) return;
          sessionIdRef.current = created.id;
          sessionRevisionRef.current = created.revision;
          setSyncStatus("synced");
          return;
        }
        const getRes = await fetch(`${base}/${encodeURIComponent(existing.id)}`, { credentials: "same-origin" });
        if (!getRes.ok) throw new Error(`HTTP ${getRes.status}`);
        const state = (await getRes.json()) as { id: string; revision: number; xml: string };
        if (cancelled) return;
        sessionIdRef.current = existing.id;
        sessionRevisionRef.current = state.revision;
        if (state.xml === initialXmlRef.current) {
          setSyncStatus("synced");
          return;
        }
        // 字符串不同时再做语义比对，避免 revision 递增或 mxGraph 重排属性顺序触发误报。
        const semanticCheck = drawioXmlToWorkflowConversion(state.xml, { baseRecipe: recipeRef.current });
        if (
          semanticCheck.ok
          && !semanticCheck.hasStructuralChanges
          && !semanticCheck.hasLayoutChanges
          && !semanticCheck.hasUnrecognized
        ) {
          setSyncStatus("synced");
          return;
        }
        // 已有会话内容与当前工作流存在实质差异：不静默覆写远端，提示作者选择是否载入远端会话
        setRemotePendingXml({ revision: state.revision, xml: state.xml });
        setSyncNotice("检测到该工作流已有未同步的 draw.io 会话内容，当前展示工作流版本；如需继续上次会话可点击载入。");
        setSyncStatus("conflict");
      } catch {
        // 独立单测或未挂载 Runtime draw.io 路由时静默降级为纯本地 iframe 模式
        if (!cancelled) {
          sessionIdRef.current = null;
          setSyncStatus("local");
        }
      }
    };

    void connectSession();
    return () => {
      cancelled = true;
    };
  }, [encoded.ok, narratorId, recipe.id, isUnsavedNew]);

  // 单飞串行推送：同一时刻最多一个 POST .../state 在途，避免去抖与 flush 并发造成自撞 409。
  const drainSyncQueue = useCallback(async () => {
    if (inFlightSyncRef.current) {
      await inFlightSyncRef.current;
    }
    const run = async () => {
      while (pendingXmlRef.current !== null && mountedRef.current) {
        const sid = sessionIdRef.current;
        if (!narratorId || !sid) {
          pendingXmlRef.current = null;
          return;
        }
        const xml = pendingXmlRef.current;
        pendingXmlRef.current = null;
        const base = `/api/narrators/${encodeURIComponent(narratorId)}/drawio-sessions/${encodeURIComponent(sid)}`;
        setSyncStatus("saving");
        try {
          const res = await fetch(`${base}/state`, {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ baseRevision: sessionRevisionRef.current, xml }),
          });
          if (!mountedRef.current) return;
          if (res.ok) {
            const body = (await res.json()) as { revision: number };
            sessionRevisionRef.current = body.revision;
            setRemotePendingXml(null);
            setSyncStatus("synced");
            continue;
          }
          if (res.status === 409) {
            setSyncStatus("conflict");
            const getRes = await fetch(base, { credentials: "same-origin" });
            if (getRes.ok && mountedRef.current) {
              const remote = (await getRes.json()) as { revision: number; xml: string };
              sessionRevisionRef.current = remote.revision;
              if (!dirtyRef.current) {
                latestXmlRef.current = remote.xml;
                setManualXml(remote.xml);
                postToIframe({ action: "load", xml: remote.xml, autosave: true });
                setSyncNotice("叙述者刚刚更新了这张 draw.io 画布，已自动同步最新内容");
                setSyncStatus("synced");
              } else {
                // 本地有手改时绝不静默覆写，保留本地内容并让作者决定是否载入远端版本。
                setRemotePendingXml({ revision: remote.revision, xml: remote.xml });
                setSyncNotice("叙述者刚刚更新了这张 draw.io 会话，已保留你当前的修改；可点击「载入远端版本」覆盖本地。");
              }
            }
            return;
          }
          setSyncStatus("local");
          return;
        } catch {
          if (mountedRef.current) setSyncStatus("local");
          return;
        }
      }
    };
    const promise = run();
    inFlightSyncRef.current = promise;
    try {
      await promise;
    } finally {
      if (inFlightSyncRef.current === promise) inFlightSyncRef.current = null;
    }
  }, [narratorId, postToIframe]);

  const flushPendingSync = useCallback(async () => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    await drainSyncQueue();
  }, [drainSyncQueue]);

  const scheduleSessionSync = useCallback((xml: string) => {
    if (!narratorId || !sessionIdRef.current) return;
    pendingXmlRef.current = xml;
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      void drainSyncQueue();
    }, DRAWIO_AUTOSAVE_DEBOUNCE_MS);
  }, [narratorId, drainSyncQueue]);

  const applyRemoteSessionXml = () => {
    if (!remotePendingXml) return;
    sessionRevisionRef.current = remotePendingXml.revision;
    latestXmlRef.current = remotePendingXml.xml;
    setManualXml(remotePendingXml.xml);
    postToIframe({ action: "load", xml: remotePendingXml.xml, autosave: true });
    setRemotePendingXml(null);
    setSyncNotice("已载入远端 draw.io 会话内容");
    setSyncStatus("synced");
    setDirty(true);
  };

  // 监听同源 draw.io iframe 的 proto=json 消息
  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (typeof window === "undefined") return;
      if (event.origin !== window.location.origin) return;
      const frameWindow = iframeRef.current?.contentWindow;
      if (!frameWindow || event.source !== frameWindow) return;

      let decoded: unknown = event.data;
      if (typeof decoded === "string") {
        try {
          decoded = JSON.parse(decoded);
        } catch {
          return;
        }
      }
      if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return;
      const msg = decoded as Record<string, unknown>;
      const eventName = msg.event;
      if (eventName === "configure") {
        postToIframe({ action: "configure", config: buildDrawioEmbedConfig(darkRef.current) });
        return;
      }
      if (eventName === "init") {
        initReceivedRef.current = true;
        setPhase("ready");
        postToIframe({ action: "load", xml: latestXmlRef.current, autosave: true });
        return;
      }
      if ((eventName === "autosave" || eventName === "save") && typeof msg.xml === "string") {
        latestXmlRef.current = msg.xml;
        setManualXml(msg.xml);
        setDirty(true);
        scheduleSessionSync(msg.xml);
      }
    };

    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [postToIframe, scheduleSessionSync]);

  const convertBack = async (mode: "apply" | "propose") => {
    setBusy(true);
    setError(null);
    try {
      await flushPendingSync();
      const xmlToConvert = showXmlFallback ? manualXml : latestXmlRef.current;
      if (isUnsavedNew) {
        const converted = drawioXmlToWorkflowConversion(xmlToConvert, { baseRecipe: recipe });
        if (!mountedRef.current) return;
        if (!converted.ok) {
          setError({ message: converted.explanation.what, explanation: converted.explanation });
          return;
        }
        onApplyLocal(converted.recipe, converted.unrecognizedSuggestions);
        return;
      }

      // 作者从工作流界面提交的 draw.io 转换：不传 narratorId，避免把作者操作误标为 AI 提议。
      const res = await fetch(`${apiBase}/workflow-recipes/${encodeURIComponent(recipe.id)}/drawio`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          xml: xmlToConvert,
          mode,
          expectedRevision,
        }),
      });
      const body = (await res.json().catch(() => null)) as
        | {
            outcome?: "applied" | "unchanged" | "proposal";
            recipe?: WorkflowGraphRecipe;
            ledger?: WorkflowRecipeLedgerClientView;
            proposal?: WorkflowProposalResponse["proposal"];
            error?: string;
            code?: string;
            explanation?: WorkflowExplanationText;
            notice?: WorkflowExplanationText;
          }
        | null;
      if (!mountedRef.current) return;
      if (!res.ok) {
        const explanation = body?.explanation;
        const suggestPropose = mode === "apply" && res.status === 400 && body?.code === "graph-invalid";
        setError({
          message: explanation?.what ?? body?.error ?? `转回工作流失败（HTTP ${res.status}）`,
          ...(explanation ? { explanation } : {}),
          suggestPropose,
          conflict: res.status === 409,
        });
        return;
      }
      if (body?.outcome === "proposal") {
        onProposalCreated({
          ...(body.proposal ? { proposal: body.proposal } : {}),
          ...(body.notice?.what ? { note: body.notice.what } : {}),
        });
        return;
      }
      if (body?.recipe && body.ledger) {
        // 保存成功后尽量把规范化的最新 XML 回写 Runtime 会话，避免下次重开因 revision 不一致产生差异提示。
        if (body.outcome === "applied" && narratorId && sessionIdRef.current) {
          const syncedEnc = workflowRecipeToDrawioXml(body.recipe);
          if (syncedEnc.ok) {
            const sessionBase = `/api/narrators/${encodeURIComponent(narratorId)}/drawio-sessions/${encodeURIComponent(sessionIdRef.current)}`;
            try {
              const syncRes = await fetch(`${sessionBase}/state`, {
                method: "POST",
                credentials: "same-origin",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ baseRevision: sessionRevisionRef.current, xml: syncedEnc.xml }),
              });
              if (syncRes.ok) {
                const syncBody = (await syncRes.json().catch(() => null)) as { revision?: number } | null;
                if (typeof syncBody?.revision === "number") {
                  sessionRevisionRef.current = syncBody.revision;
                }
              }
            } catch {
              // 会话回写为 best-effort，不阻塞工作流保存返回。
            }
          }
        }
        onApplied(body.recipe, body.ledger, body.outcome === "unchanged" ? "unchanged" : "applied");
        return;
      }
      onBackToCanvas();
    } catch (cause) {
      if (!mountedRef.current) return;
      const msg = cause instanceof Error ? cause.message : "网络或服务异常";
      setError({
        message: msg,
        explanation: {
          what: `转回工作流时发生错误：${msg}`,
          why: "请求未能到达服务端或返回了无法识别的内容",
          action: "请确认本地服务正常运行后重试，或切换 XML 文本暂存内容",
        },
      });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const requestExit = () => {
    if (dirty && !confirmExit) {
      setConfirmExit(true);
      return;
    }
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    onBackToCanvas();
  };

  const iframeUrl = useMemo(() => buildDrawioIframeUrl(dark), [dark]);

  return (
    <div className="flex h-full min-h-[500px] flex-col gap-2" data-testid="workflow-drawio-editor">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-2.5 py-1.5 text-xs">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="inline-flex min-w-0 items-center gap-1 font-semibold text-foreground">
            <FileCode2 className="size-3.5 shrink-0 text-primary" />
            <span className="max-w-[180px] truncate">{recipe.name}</span>
            <span className="shrink-0 font-normal text-muted-foreground">· draw.io</span>
          </span>
          <span
            className="rounded-full bg-card px-1.5 py-0.5 text-2xs text-muted-foreground"
            data-testid="workflow-drawio-sync-status"
          >
            {syncStatus === "connecting"
              ? "正在连接叙述者会话…"
              : syncStatus === "saving"
                ? "正在同步会话…"
                : syncStatus === "synced"
                  ? "已连接叙述者会话"
                  : syncStatus === "conflict"
                    ? "检测到远端差异"
                    : "本地画布"}
          </span>
          {dirty ? <span className="text-2xs font-medium text-warning">有未转回的修改</span> : null}
          {syncNotice ? (
            <span className="inline-flex items-center gap-1 rounded bg-primary/10 px-1.5 py-0.5 text-2xs text-primary">
              <Sparkles className="size-3" />
              {syncNotice}
            </span>
          ) : null}
          {remotePendingXml ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="border-primary/40 bg-primary/10 text-primary hover:bg-primary/20"
              onClick={applyRemoteSessionXml}
              data-testid="workflow-drawio-load-remote"
            >
              载入远端版本
            </Button>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => setShowXmlFallback((v) => !v)}
            data-testid="workflow-drawio-xml-toggle"
          >
            <FileCode2 className="size-3" />
            {showXmlFallback ? "回到画布" : "XML 文本"}
          </Button>
          {!isUnsavedNew ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => void convertBack("propose")}
              disabled={busy || !encoded.ok}
              data-testid="workflow-drawio-propose"
              title="不直接覆盖当前工作流，转为三色差异审阅提议"
            >
              <GitCompare className="size-3" />
              按提议审阅转回
            </Button>
          ) : null}
          <Button
            type="button"
            size="xs"
            variant="default"
            onClick={() => void convertBack("apply")}
            disabled={busy || !encoded.ok}
            data-testid="workflow-drawio-apply"
          >
            <CheckCircle2 className="size-3" />
            {busy ? "正在转换…" : "转回工作流"}
          </Button>
          {confirmExit ? (
            <div className="inline-flex items-center gap-1 rounded-md border border-warning/60 bg-warning/10 px-1.5 py-0.5 text-2xs text-warning">
              <span>放弃未转回修改？</span>
              <button type="button" className="font-semibold underline" onClick={requestExit}>确认返回</button>
              <button type="button" className="text-muted-foreground hover:text-foreground" onClick={() => setConfirmExit(false)}>取消</button>
            </div>
          ) : (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={requestExit}
              data-testid="workflow-drawio-back"
            >
              <ArrowLeft className="size-3" />
              返回节点画布
            </Button>
          )}
        </div>
      </div>

      {error ? (
        <div role="alert" className="shrink-0 space-y-0.5 rounded-md border border-destructive/40 bg-destructive/5 p-2 text-xs text-destructive" data-testid="workflow-drawio-error">
          <div className="flex items-center gap-1 font-medium">
            <AlertCircle className="size-3.5 shrink-0" />
            {error.explanation?.what ?? error.message}
          </div>
          {error.explanation ? (
            <>
              <div>原因：{error.explanation.why}</div>
              <div>建议：{error.explanation.action}</div>
            </>
          ) : null}
          <div className="mt-1 flex flex-wrap gap-2">
            {error.suggestPropose && !isUnsavedNew ? (
              <button
                type="button"
                className="rounded border border-destructive/40 px-2 py-0.5 text-2xs hover:bg-destructive/10"
                onClick={() => void convertBack("propose")}
                disabled={busy}
              >
                按提议审阅转回（保留当前已发布方案，带回节点画布修线）
              </button>
            ) : null}
            {error.conflict && onReload ? (
              <button
                type="button"
                className="rounded border border-destructive/40 px-2 py-0.5 text-2xs hover:bg-destructive/10"
                onClick={() => {
                  onReload();
                  onBackToCanvas();
                }}
              >
                放弃本次编辑并重新载入
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="relative min-h-[420px] flex-1 overflow-hidden rounded-lg border border-border bg-background">
        {phase === "encode-error" && !encoded.ok ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-xs">
            <AlertCircle className="size-6 text-destructive" />
            <div className="font-semibold text-foreground">{encoded.explanation.what}</div>
            <div className="text-muted-foreground">原因：{encoded.explanation.why}</div>
            <div className="text-muted-foreground">建议：{encoded.explanation.action}</div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="mt-2"
                onClick={onBackToCanvas}
              >
                返回节点画布
              </Button>
          </div>
        ) : showXmlFallback ? (
          <div className="flex h-full flex-col gap-2 p-3">
            <div className="text-2xs text-muted-foreground">
              可直接粘贴或导出未压缩的 draw.io mxfile XML，然后点击上方「转回工作流」。
            </div>
            <textarea
              value={manualXml}
              onChange={(e) => {
                setManualXml(e.target.value);
                latestXmlRef.current = e.target.value;
                setDirty(true);
                scheduleSessionSync(e.target.value);
              }}
              className="min-h-0 flex-1 resize-none rounded border border-border bg-card p-2 font-mono text-2xs text-foreground"
              aria-label="draw.io XML 内容"
              data-testid="workflow-drawio-xml-textarea"
            />
          </div>
        ) : phase === "missing" || phase === "timeout" ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-xs" data-testid="workflow-drawio-unavailable">
            <AlertCircle className="size-6 text-warning" />
            <div className="font-semibold text-foreground">
              {phase === "missing" ? "未检测到本地 draw.io 静态资源" : "draw.io 编辑器启动超时"}
            </div>
            <div className="text-muted-foreground">
              原因：{phase === "missing" ? "当前服务的 /drawio/index.html 不可访问" : "编辑器在 10 秒内没有完成初始化握手"}
            </div>
            <div className="text-muted-foreground">
              建议：点击重试，或切到「XML 文本」导入/导出未压缩 mxfile XML；也可直接返回节点画布继续编辑
            </div>
            <div className="mt-2 flex items-center gap-2">
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => setProbeSeq((n) => n + 1)}
              >
                <RefreshCw className="size-3" />
                重试
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => setShowXmlFallback(true)}
              >
                打开 XML 文本
              </Button>
              <Button
                type="button"
                size="xs"
                variant="default"
                onClick={requestExit}
              >
                返回节点画布
              </Button>
            </div>
          </div>
        ) : (
          <>
            {(phase === "probing" || phase === "loading") ? (
              <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-background/85 text-xs text-muted-foreground">
                正在载入 draw.io 编辑器…
              </div>
            ) : null}
            {(phase === "loading" || phase === "ready") ? (
              <iframe
                ref={iframeRef}
                src={iframeUrl}
                title={`draw.io 编辑 - ${recipe.name}`}
                className={cn("h-full min-h-[420px] w-full border-0", dark ? "bg-background" : "bg-white")}
                data-testid="workflow-drawio-iframe"
              />
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
