import { useEffect, useMemo, useState } from "react";
import { ImagePlus, PlugZap, Plus, Trash2 } from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { SimpleSelect } from "@/components/ui/simple-select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { notify } from "@/lib/notify";
import {
  createMediaProvidersClient,
  type MediaCapability,
  type MediaProviderProtocol,
  type MediaProvidersClient,
  type PublicMediaProviderConfig,
} from "../../runtime-admin/media-providers";
import { SettingsGroup, SettingsPage, SettingsSaveBar } from "../components/SettingsPage";

const defaultClient = createMediaProvidersClient();

const PROTOCOL_OPTIONS: ReadonlyArray<{ value: MediaProviderProtocol; label: string; hint: string }> = [
  { value: "openai-image", label: "OpenAI 兼容生图 API", hint: "POST /images/generations（支持 gpt-image-1、Flux/中转站）" },
  { value: "gemini-image", label: "Gemini / Imagen API", hint: "支持 generateContent 原生生图与 Imagen predict" },
  { value: "comfyui", label: "本地 / 内网 ComfyUI", hint: "调用 /prompt + /history + /view，支持生图与生视频工作流 JSON" },
  { value: "webhook-async", label: "通用异步 Webhook（可灵 / Runway / Veo / 自建）", hint: "支持 submit / poll / cancel 与 HMAC-SHA256 签名" },
];

const ALL_CAPABILITIES: ReadonlyArray<{ id: MediaCapability; label: string }> = [
  { id: "text-to-image", label: "文生图" },
  { id: "image-to-image", label: "图生图" },
  { id: "image-to-video", label: "图生视频" },
  { id: "text-to-video", label: "文生视频" },
];

interface ProviderDraft {
  id: string;
  name: string;
  protocol: MediaProviderProtocol;
  enabled: boolean;
  baseUrl: string;
  model: string;
  capabilities: MediaCapability[];
  apiKey: string;
  defaultSize: string;
  defaultQuality: string;
  apiStyle: "generateContent" | "imagen";
  comfyWorkflowTemplate: string;
  webhookPollUrlTemplate: string;
  webhookCancelUrlTemplate: string;
  webhookSecret: string;
}

function emptyDraft(protocol: MediaProviderProtocol = "openai-image"): ProviderDraft {
  if (protocol === "comfyui") {
    return {
      id: `comfyui_${Date.now().toString(36).slice(-4)}`,
      name: "本地 ComfyUI",
      protocol: "comfyui",
      enabled: true,
      baseUrl: "http://127.0.0.1:8188",
      model: "",
      capabilities: ["text-to-image", "image-to-image"],
      apiKey: "",
      defaultSize: "1024x1024",
      defaultQuality: "",
      apiStyle: "generateContent",
      comfyWorkflowTemplate: "",
      webhookPollUrlTemplate: "",
      webhookCancelUrlTemplate: "",
      webhookSecret: "",
    };
  }
  if (protocol === "gemini-image") {
    return {
      id: `gemini_${Date.now().toString(36).slice(-4)}`,
      name: "Gemini Image",
      protocol: "gemini-image",
      enabled: true,
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      model: "gemini-2.5-flash-image",
      capabilities: ["text-to-image", "image-to-image"],
      apiKey: "",
      defaultSize: "",
      defaultQuality: "",
      apiStyle: "generateContent",
      comfyWorkflowTemplate: "",
      webhookPollUrlTemplate: "",
      webhookCancelUrlTemplate: "",
      webhookSecret: "",
    };
  }
  if (protocol === "webhook-async") {
    return {
      id: `webhook_${Date.now().toString(36).slice(-4)}`,
      name: "异步视频 / 生图 Webhook",
      protocol: "webhook-async",
      enabled: true,
      baseUrl: "https://api.example.com/media/jobs",
      model: "",
      capabilities: ["image-to-video", "text-to-video"],
      apiKey: "",
      defaultSize: "",
      defaultQuality: "",
      apiStyle: "generateContent",
      comfyWorkflowTemplate: "",
      webhookPollUrlTemplate: "https://api.example.com/media/jobs/{jobId}",
      webhookCancelUrlTemplate: "https://api.example.com/media/jobs/{jobId}/cancel",
      webhookSecret: "",
    };
  }
  return {
    id: `openai_img_${Date.now().toString(36).slice(-4)}`,
    name: "OpenAI 兼容生图",
    protocol: "openai-image",
    enabled: true,
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-image-1",
    capabilities: ["text-to-image", "image-to-image"],
    apiKey: "",
    defaultSize: "1024x1024",
    defaultQuality: "high",
    apiStyle: "generateContent",
    comfyWorkflowTemplate: "",
    webhookPollUrlTemplate: "",
    webhookCancelUrlTemplate: "",
    webhookSecret: "",
  };
}

function draftFromConfig(cfg: PublicMediaProviderConfig): ProviderDraft {
  return {
    id: cfg.id,
    name: cfg.name,
    protocol: cfg.protocol,
    enabled: cfg.enabled,
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    capabilities: [...cfg.capabilities],
    apiKey: cfg.apiKeyMasked,
    defaultSize: cfg.defaultSize ?? "",
    defaultQuality: cfg.defaultQuality ?? "",
    apiStyle: cfg.apiStyle ?? "generateContent",
    comfyWorkflowTemplate: cfg.comfyWorkflowTemplate ?? "",
    webhookPollUrlTemplate: cfg.webhookPollUrlTemplate ?? "",
    webhookCancelUrlTemplate: cfg.webhookCancelUrlTemplate ?? "",
    webhookSecret: cfg.hasWebhookSecret ? "********" : "",
  };
}

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

export interface MediaProvidersSettingsPanelProps {
  readonly client?: MediaProvidersClient;
}

export function MediaProvidersSettingsPanel({ client = defaultClient }: MediaProvidersSettingsPanelProps) {
  const [providers, setProviders] = useState<readonly PublicMediaProviderConfig[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<ProviderDraft | null>(null);
  const [savedSnapshot, setSavedSnapshot] = useState<ProviderDraft | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [probeSummary, setProbeSummary] = useState<{ ok: boolean; detail: string; latencyMs: number } | null>(null);

  useEffect(() => {
    let active = true;
    client.list()
      .then(({ providers: list }) => {
        if (!active) return;
        setProviders(list);
        if (list.length > 0) {
          const first = list[0]!;
          const next = draftFromConfig(first);
          setSelectedId(first.id);
          setDraft(next);
          setSavedSnapshot(next);
        }
      })
      .catch((reason) => {
        if (active) setError(errorMessage(reason));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [client]);

  const dirty = useMemo(() => {
    if (!draft) return false;
    if (!savedSnapshot) return true;
    return JSON.stringify(draft) !== JSON.stringify(savedSnapshot);
  }, [draft, savedSnapshot]);

  function selectProvider(cfg: PublicMediaProviderConfig) {
    const next = draftFromConfig(cfg);
    setSelectedId(cfg.id);
    setDraft(next);
    setSavedSnapshot(next);
    setError(null);
    setProbeSummary(null);
  }

  function startNewProvider(protocol: MediaProviderProtocol = "openai-image") {
    const next = emptyDraft(protocol);
    setSelectedId(null);
    setDraft(next);
    setSavedSnapshot(null);
    setError(null);
    setProbeSummary(null);
  }

  function toggleCapability(cap: MediaCapability) {
    if (!draft) return;
    const exists = draft.capabilities.includes(cap);
    const next = exists
      ? draft.capabilities.filter((item) => item !== cap)
      : [...draft.capabilities, cap];
    if (next.length === 0) return;
    setDraft({ ...draft, capabilities: next });
  }

  async function handleSave(): Promise<PublicMediaProviderConfig | null> {
    if (!draft) return null;
    if (!draft.id.trim() || !draft.name.trim() || !draft.baseUrl.trim()) {
      setError("ID、显示名称与接口地址不能为空。");
      return null;
    }
    setSaving(true);
    setError(null);
    try {
      const { provider, providers: nextList } = await client.save({
        id: draft.id.trim(),
        name: draft.name.trim(),
        protocol: draft.protocol,
        enabled: draft.enabled,
        baseUrl: draft.baseUrl.trim(),
        model: draft.model.trim(),
        capabilities: draft.capabilities,
        apiKey: draft.apiKey,
        ...(draft.defaultSize.trim() ? { defaultSize: draft.defaultSize.trim() } : {}),
        ...(draft.defaultQuality.trim() ? { defaultQuality: draft.defaultQuality.trim() } : {}),
        ...(draft.protocol === "gemini-image" ? { apiStyle: draft.apiStyle } : {}),
        ...(draft.protocol === "comfyui" ? { comfyWorkflowTemplate: draft.comfyWorkflowTemplate } : {}),
        ...(draft.protocol === "webhook-async" && draft.webhookPollUrlTemplate.trim()
          ? { webhookPollUrlTemplate: draft.webhookPollUrlTemplate.trim() }
          : {}),
        ...(draft.protocol === "webhook-async" && draft.webhookCancelUrlTemplate.trim()
          ? { webhookCancelUrlTemplate: draft.webhookCancelUrlTemplate.trim() }
          : {}),
        ...(draft.protocol === "webhook-async" ? { webhookSecret: draft.webhookSecret } : {}),
      });
      setProviders(nextList);
      const nextDraft = draftFromConfig(provider);
      setSelectedId(provider.id);
      setDraft(nextDraft);
      setSavedSnapshot(nextDraft);
      notify.success("媒体 Provider 已保存", {
        description: `「${provider.name}」已加密写入本机设置库并立即生效。`,
      });
      return provider;
    } catch (reason) {
      const message = errorMessage(reason);
      setError(message);
      notify.error("保存媒体 Provider 失败", { description: message });
      return null;
    } finally {
      setSaving(false);
    }
  }

  async function handleTest() {
    if (!draft) return;
    setTesting(true);
    setError(null);
    setProbeSummary(null);
    try {
      let targetId = selectedId;
      if (!targetId || dirty) {
        const saved = await handleSave();
        if (!saved) return;
        targetId = saved.id;
      }
      const res = await client.test(targetId);
      setProbeSummary(res);
      if (res.ok) {
        notify.success("端点测试通过", { description: `${res.detail}（${res.latencyMs}ms）` });
      } else {
        setError(res.detail);
        notify.error("端点连通失败", { description: res.detail });
      }
    } catch (reason) {
      const message = errorMessage(reason);
      setError(message);
      notify.error("端点连通失败", { description: message });
    } finally {
      setTesting(false);
    }
  }

  async function handleDelete() {
    if (!selectedId) {
      setDraft(null);
      setSavedSnapshot(null);
      return;
    }
    setDeleting(true);
    setError(null);
    try {
      const { providers: nextList } = await client.remove(selectedId);
      setProviders(nextList);
      if (nextList.length > 0) {
        selectProvider(nextList[0]!);
      } else {
        setSelectedId(null);
        setDraft(null);
        setSavedSnapshot(null);
      }
      notify.success("已删除媒体 Provider");
    } catch (reason) {
      const message = errorMessage(reason);
      setError(message);
      notify.error("删除失败", { description: message });
    } finally {
      setDeleting(false);
    }
  }

  if (loading) {
    return <p className="py-8 text-center text-sm text-muted-foreground">正在读取多模态媒体 Provider 配置…</p>;
  }

  const protocolHint = draft
    ? PROTOCOL_OPTIONS.find((item) => item.value === draft.protocol)?.hint
    : undefined;

  return (
    <SettingsPage
      title="多模态生图 / 视频"
      description="统一配置生图与视频生成端点，供工作流分镜、世界地图底图、角色立绘与场景插图共用。密钥按本机 AES-256-GCM 加密落库，仅管理员可修改。"
      actions={
        <Button type="button" variant="outline" onClick={() => startNewProvider("openai-image")}>
          <Plus className="mr-1.5 size-4" />
          新增端点
        </Button>
      }
    >
      {error ? (
        <Alert>
          <AlertTitle>操作未完成</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      {probeSummary ? (
        <Alert>
          <AlertTitle>{probeSummary.ok ? `连通正常（${probeSummary.latencyMs}ms）` : "连通失败"}</AlertTitle>
          <AlertDescription>{probeSummary.detail}</AlertDescription>
        </Alert>
      ) : null}

      <SettingsGroup
        title="已配置的媒体端点"
        description="启用至少一个支持文生图的端点即可在工作流、地图与角色卡中真实出图；未配置时系统会给出清晰指引，不会伪造占位图。"
      >
        {providers.length === 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-dashed border-border p-4">
            <div className="flex items-center gap-2.5 text-sm text-muted-foreground">
              <ImagePlus className="size-4 shrink-0" />
              <span>尚未配置多模态端点，可快速添加 OpenAI、Gemini、本地 ComfyUI 或异步 Webhook。</span>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" variant="outline" onClick={() => startNewProvider("openai-image")}>OpenAI 生图</Button>
              <Button type="button" size="sm" variant="outline" onClick={() => startNewProvider("comfyui")}>本地 ComfyUI</Button>
              <Button type="button" size="sm" variant="outline" onClick={() => startNewProvider("webhook-async")}>异步 Webhook</Button>
            </div>
          </div>
        ) : (
          <div className="grid gap-2 sm:grid-cols-2">
            {providers.map((item) => {
              const active = selectedId === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => selectProvider(item)}
                  className={`flex flex-col gap-1.5 rounded-lg border p-3 text-left transition-colors ${
                    active
                      ? "border-primary bg-primary/5"
                      : "border-border bg-card hover:bg-muted/40"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-sm font-medium text-foreground">{item.name}</span>
                    <Badge variant={item.enabled ? "default" : "secondary"}>
                      {item.enabled ? "已启用" : "已停用"}
                    </Badge>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                    <span>{PROTOCOL_OPTIONS.find((opt) => opt.value === item.protocol)?.label ?? item.protocol}</span>
                    {item.model ? <span>· {item.model}</span> : null}
                    <span>
                      · {item.capabilities.map((cap) => ALL_CAPABILITIES.find((opt) => opt.id === cap)?.label ?? cap).join(" / ")}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </SettingsGroup>

      {draft ? (
        <SettingsGroup
          title={selectedId ? `编辑端点：${draft.name || draft.id}` : "新建媒体端点"}
          description={protocolHint}
        >
          <div className="flex flex-wrap items-center justify-between gap-2 pb-1">
            <div className="flex items-center gap-2">
              <Switch
                aria-label="启用该媒体端点"
                checked={draft.enabled}
                onCheckedChange={(checked) => setDraft({ ...draft, enabled: checked })}
              />
              <span className="text-sm text-foreground">{draft.enabled ? "已启用" : "已停用"}</span>
            </div>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void handleTest()}
                disabled={testing || saving}
              >
                <PlugZap className="mr-1.5 size-4" />
                {testing ? "测试中…" : "测试连接"}
              </Button>
              {selectedId ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => void handleDelete()}
                  disabled={deleting || saving}
                >
                  <Trash2 className="mr-1.5 size-4" />
                  删除
                </Button>
              ) : null}
            </div>
          </div>

          <FieldGroup className="grid gap-4 sm:grid-cols-2">
            <Field>
              <FieldLabel htmlFor="media-provider-id">唯一 ID</FieldLabel>
              <Input
                id="media-provider-id"
                aria-label="媒体端点 ID"
                value={draft.id}
                disabled={Boolean(selectedId)}
                onChange={(e) => setDraft({ ...draft, id: e.currentTarget.value })}
                placeholder="openai_main"
              />
              <FieldDescription>仅字母、数字、下划线与连字符，工作流与书籍配置通过此 ID 引用。</FieldDescription>
            </Field>
            <Field>
              <FieldLabel htmlFor="media-provider-name">显示名称</FieldLabel>
              <Input
                id="media-provider-name"
                aria-label="媒体端点名称"
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.currentTarget.value })}
                placeholder="主生图服务"
              />
            </Field>
            <Field className="sm:col-span-2">
              <FieldLabel htmlFor="media-provider-protocol">协议类型</FieldLabel>
              <SimpleSelect
                value={draft.protocol}
                onValueChange={(value) => setDraft({ ...draft, protocol: value as MediaProviderProtocol })}
                options={PROTOCOL_OPTIONS.map((opt) => ({ value: opt.value, label: opt.label }))}
              />
            </Field>
            <Field className="sm:col-span-2">
              <FieldLabel htmlFor="media-provider-baseurl">接口地址（Base URL）</FieldLabel>
              <Input
                id="media-provider-baseurl"
                aria-label="媒体端点地址"
                value={draft.baseUrl}
                onChange={(e) => setDraft({ ...draft, baseUrl: e.currentTarget.value })}
                placeholder="https://api.openai.com/v1 或 http://127.0.0.1:8188"
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="media-provider-model">默认模型</FieldLabel>
              <Input
                id="media-provider-model"
                aria-label="默认媒体模型"
                value={draft.model}
                onChange={(e) => setDraft({ ...draft, model: e.currentTarget.value })}
                placeholder={draft.protocol === "comfyui" ? "可选（留空由工作流 JSON 决定）" : "gpt-image-1"}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="media-provider-size">默认尺寸</FieldLabel>
              <Input
                id="media-provider-size"
                aria-label="默认尺寸"
                value={draft.defaultSize}
                onChange={(e) => setDraft({ ...draft, defaultSize: e.currentTarget.value })}
                placeholder="1024x1024"
              />
            </Field>
            <Field className="sm:col-span-2">
              <FieldLabel htmlFor="media-provider-apikey">API Key（本地 ComfyUI 可留空）</FieldLabel>
              <Input
                id="media-provider-apikey"
                aria-label="媒体端点 API Key"
                type="password"
                autoComplete="off"
                value={draft.apiKey}
                onChange={(e) => setDraft({ ...draft, apiKey: e.currentTarget.value })}
                placeholder="sk-…（保留脱敏占位符则维持原密钥不变）"
              />
            </Field>

            <Field className="sm:col-span-2">
              <FieldLabel>声明支持的能力</FieldLabel>
              <div className="flex flex-wrap gap-2 pt-1">
                {ALL_CAPABILITIES.map((cap) => {
                  const active = draft.capabilities.includes(cap.id);
                  return (
                    <Button
                      key={cap.id}
                      type="button"
                      size="sm"
                      variant={active ? "default" : "outline"}
                      onClick={() => toggleCapability(cap.id)}
                    >
                      {cap.label}
                    </Button>
                  );
                })}
              </div>
            </Field>

            {draft.protocol === "gemini-image" ? (
              <Field className="sm:col-span-2">
                <FieldLabel>Gemini 接口风格</FieldLabel>
                <SimpleSelect
                  value={draft.apiStyle}
                  onValueChange={(value) => setDraft({ ...draft, apiStyle: value as "generateContent" | "imagen" })}
                  options={[
                    { value: "generateContent", label: "generateContent（Gemini 原生生图模型）" },
                    { value: "imagen", label: "predict（Imagen 3 / 4 系列模型）" },
                  ]}
                />
              </Field>
            ) : null}

            {draft.protocol === "comfyui" ? (
              <Field className="sm:col-span-2">
                <FieldLabel htmlFor="media-comfy-template">ComfyUI API 工作流 JSON 模板</FieldLabel>
                <Textarea
                  id="media-comfy-template"
                  aria-label="ComfyUI 工作流模板"
                  rows={8}
                  className="font-mono text-xs"
                  value={draft.comfyWorkflowTemplate}
                  onChange={(e) => setDraft({ ...draft, comfyWorkflowTemplate: e.currentTarget.value })}
                  placeholder={'粘贴 ComfyUI 「Save (API Format)」导出的 JSON；支持 {{PROMPT}} / {{NEGATIVE_PROMPT}} / {{SEED}} / {{WIDTH}} / {{HEIGHT}} / {{INPUT_IMAGE}}'}
                />
              </Field>
            ) : null}

            {draft.protocol === "webhook-async" ? (
              <>
                <Field className="sm:col-span-2">
                  <FieldLabel htmlFor="media-webhook-poll">状态轮询 URL 模板</FieldLabel>
                  <Input
                    id="media-webhook-poll"
                    aria-label="Webhook 轮询地址模板"
                    value={draft.webhookPollUrlTemplate}
                    onChange={(e) => setDraft({ ...draft, webhookPollUrlTemplate: e.currentTarget.value })}
                    placeholder="https://api.example.com/media/jobs/{jobId}"
                  />
                </Field>
                <Field className="sm:col-span-2">
                  <FieldLabel htmlFor="media-webhook-cancel">取消任务 URL 模板（可选）</FieldLabel>
                  <Input
                    id="media-webhook-cancel"
                    aria-label="Webhook 取消地址模板"
                    value={draft.webhookCancelUrlTemplate}
                    onChange={(e) => setDraft({ ...draft, webhookCancelUrlTemplate: e.currentTarget.value })}
                    placeholder="https://api.example.com/media/jobs/{jobId}/cancel"
                  />
                </Field>
                <Field className="sm:col-span-2">
                  <FieldLabel htmlFor="media-webhook-secret">HMAC 签名密钥（可选）</FieldLabel>
                  <Input
                    id="media-webhook-secret"
                    aria-label="Webhook HMAC 签名密钥"
                    type="password"
                    autoComplete="off"
                    value={draft.webhookSecret}
                    onChange={(e) => setDraft({ ...draft, webhookSecret: e.currentTarget.value })}
                    placeholder="填写后外发请求会附带 X-NovelFork-Signature: sha256=…"
                  />
                </Field>
              </>
            ) : null}
          </FieldGroup>

          <SettingsSaveBar
            dirty={dirty}
            saving={saving}
            saveLabel="保存媒体端点"
            onDiscard={() => {
              if (savedSnapshot) setDraft(savedSnapshot);
              setError(null);
            }}
            onSave={() => void handleSave()}
          />
        </SettingsGroup>
      ) : null}
    </SettingsPage>
  );
}
