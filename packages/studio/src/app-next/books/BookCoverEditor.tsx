/**
 * 书封编辑器（A2）：支持本地原图直传、本书媒体资产选择、参考图与外发授权确认生图候选（含真实进度、离开后重进找回、失败重试）、
 * 2:3 原图像素交互裁切、前端 Canvas 纯画面缩略图生成（≤320×480 JPEG、≤180 KiB、不叠字）、书名与作者名独立排版预览及历史版本回退。
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Crop,
  History,
  Image as ImageIcon,
  ImagePlus,
  Loader2,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Upload,
  XCircle,
} from "lucide-react";

import { coverTitle } from "@/components/BookCover";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { fetchAuthorizedMediaBlobUrl } from "@/hooks/use-api";
import { cn } from "@/lib/utils";
import type { PublicMediaProviderConfig } from "../runtime-admin/media-providers";
import {
  buildMediaAssetContentUrl,
  cancelBookMediaJob,
  getBookCoverWithHistory,
  getBookMediaAssetDetail,
  isBookCoverCandidateAsset,
  isCoverVersionConflictError,
  listBookImageAssets,
  listBookMediaJobs,
  listMediaProvidersSafe,
  putBookCover,
  retryBookCoverCandidate,
  submitCoverCandidateGeneration,
  uploadBookCoverOriginal,
  type BookCoverVersion,
  type BookMediaAssetError,
  type BookMediaAssetItem,
  type BookMediaJobItem,
} from "./book-cover-client";
import {
  clampCoverCrop,
  computeDefaultCoverCrop,
  cropsEqual,
  getCoverCropZoomPercent,
  isValidCoverThumbnailDataUrl,
  panCoverCrop,
  renderCoverThumbnailDataUrl,
  setCoverCropZoomPercent,
  validateAndInspectUploadFile,
  type CoverCrop,
} from "./book-cover-crop";

export interface BookCoverEditorProps {
  readonly bookId: string;
  readonly title: string;
  readonly onClose: () => void;
  readonly onApplied: () => void;
}

type EditorTab = "upload" | "library" | "generate" | "history";
type CropOrigin = "saved" | "auto" | "manual";

interface ImageDimensions {
  readonly width: number;
  readonly height: number;
}

interface CandidateView {
  readonly assetId: string;
  readonly title: string;
  readonly status: string;
  readonly revision: number;
  readonly jobId?: string;
  readonly progressPct: number;
  readonly stageLabel: string;
  readonly prompt: string;
  readonly style?: string;
  readonly providerId?: string;
  readonly error?: BookMediaAssetError;
  readonly updatedAt: number;
}

interface PendingGenerateConfirmation {
  readonly prompt: string;
  readonly style: string;
  readonly referenceAssetId: string;
  readonly referenceTitle: string | null;
  readonly count: number;
  readonly providerId: string;
  readonly providerLabel: string;
}

const CANDIDATE_COUNTS = [1, 2, 3, 4] as const;

function useAuthorizedMediaState(src: string | null): {
  readonly url: string | null;
  readonly loading: boolean;
  readonly failed: boolean;
} {
  const normalized = src?.trim() || null;
  const isProtected = Boolean(normalized && (normalized.startsWith("/api/") || normalized.startsWith("api/")));
  const [state, setState] = useState<{
    readonly src: string;
    readonly url: string | null;
    readonly failed: boolean;
  } | null>(null);

  useEffect(() => {
    setState(null);
    if (!normalized || !isProtected) return;
    const controller = new AbortController();
    let createdUrl: string | null = null;
    void fetchAuthorizedMediaBlobUrl(normalized, controller.signal)
      .then((blobUrl) => {
        if (controller.signal.aborted) {
          if (blobUrl) URL.revokeObjectURL(blobUrl);
          return;
        }
        createdUrl = blobUrl;
        setState({
          src: normalized,
          url: blobUrl,
          failed: blobUrl === null,
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setState({ src: normalized, url: null, failed: true });
        }
      });
    return () => {
      controller.abort();
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [normalized, isProtected]);

  if (!normalized) {
    return { url: null, loading: false, failed: false };
  }
  if (!isProtected) {
    return { url: normalized, loading: false, failed: false };
  }
  if (!state || state.src !== normalized) {
    return { url: null, loading: true, failed: false };
  }
  return { url: state.url, loading: false, failed: state.failed };
}

function AuthorizedAssetThumb({
  bookId,
  assetId,
  alt,
  className,
}: {
  readonly bookId: string;
  readonly assetId: string;
  readonly alt: string;
  readonly className?: string;
}) {
  const path = useMemo(() => buildMediaAssetContentUrl(bookId, assetId), [bookId, assetId]);
  const { url, loading, failed } = useAuthorizedMediaState(path);
  const [decodeFailed, setDecodeFailed] = useState(false);

  useEffect(() => {
    setDecodeFailed(false);
  }, [path]);

  if (loading) {
    return (
      <div
        className={cn("flex items-center justify-center rounded bg-muted/60 text-muted-foreground", className)}
        aria-hidden="true"
      >
        <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />
      </div>
    );
  }
  if (failed || decodeFailed || !url) {
    return (
      <div
        className={cn(
          "flex flex-col items-center justify-center gap-1 rounded border border-dashed border-border bg-muted/40 p-1 text-center text-2xs text-muted-foreground",
          className,
        )}
        data-testid={`asset-thumb-broken-${assetId}`}
      >
        <AlertTriangle className="size-3.5 text-destructive" />
        <span>图片失效</span>
      </div>
    );
  }
  return (
    <img
      src={url}
      alt={alt}
      className={cn("rounded object-cover bg-muted", className)}
      loading="lazy"
      onError={() => setDecodeFailed(true)}
    />
  );
}

function mergeCandidatesFromServer(
  assets: readonly BookMediaAssetItem[],
  jobs: readonly BookMediaJobItem[],
): CandidateView[] {
  const jobsByAssetId = new Map<string, BookMediaJobItem>();
  for (const job of jobs) {
    const existing = jobsByAssetId.get(job.assetId);
    if (!existing || (job.updatedAt ?? 0) >= (existing.updatedAt ?? 0)) {
      jobsByAssetId.set(job.assetId, job);
    }
  }

  const byAssetId = new Map<string, CandidateView>();

  for (const asset of assets) {
    const matchingJob = jobsByAssetId.get(asset.assetId);
    const isCoverCandidate =
      isBookCoverCandidateAsset(asset)
      || (matchingJob?.request ? isBookCoverCandidateAsset(matchingJob.request) : false);
    if (!isCoverCandidate) continue;
    const status = asset.receipt?.status ?? asset.status;
    byAssetId.set(asset.assetId, {
      assetId: asset.assetId,
      title: asset.title || asset.assetId,
      status,
      revision: asset.receipt?.revision ?? asset.revision ?? 1,
      ...(asset.jobId || matchingJob?.id ? { jobId: asset.jobId ?? matchingJob?.id } : {}),
      progressPct:
        status === "ready"
          ? 100
          : typeof matchingJob?.progressPct === "number"
            ? matchingJob.progressPct
            : 0,
      stageLabel: matchingJob?.stageLabel ?? "",
      prompt: asset.prompt ?? matchingJob?.request?.prompt ?? "",
      ...(asset.style || matchingJob?.request?.style ? { style: asset.style ?? matchingJob?.request?.style } : {}),
      ...(asset.providerId || matchingJob?.providerId ? { providerId: asset.providerId ?? matchingJob?.providerId } : {}),
      ...(asset.error || asset.receipt?.error || matchingJob?.error
        ? { error: asset.error ?? asset.receipt?.error ?? matchingJob?.error }
        : {}),
      updatedAt: asset.updatedAt ?? asset.createdAt ?? matchingJob?.updatedAt ?? 0,
    });
  }

  for (const job of jobs) {
    if (byAssetId.has(job.assetId)) continue;
    if (!job.request || !isBookCoverCandidateAsset(job.request)) continue;
    const mappedStatus =
      job.status === "succeeded"
        ? "ready"
        : job.status === "failed"
          ? "failed"
          : job.status === "cancelled"
            ? "cancelled"
            : job.status === "running"
              ? "running"
              : "queued";
    byAssetId.set(job.assetId, {
      assetId: job.assetId,
      title: job.request.title || "封面候选",
      status: mappedStatus,
      revision: 1,
      jobId: job.id,
      progressPct: typeof job.progressPct === "number" ? job.progressPct : 0,
      stageLabel: job.stageLabel ?? "",
      prompt: job.request.prompt ?? "",
      ...(job.request.style ? { style: job.request.style } : {}),
      ...(job.providerId ? { providerId: job.providerId } : {}),
      ...(job.error ? { error: job.error } : {}),
      updatedAt: job.updatedAt ?? job.createdAt ?? 0,
    });
  }

  return [...byAssetId.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

function candidateStatusLabel(status: string): string {
  switch (status) {
    case "ready":
      return "已就绪";
    case "failed":
      return "生成失败";
    case "cancelled":
      return "已取消";
    case "running":
      return "生成中";
    default:
      return "排队中";
  }
}

function formatErrorMessage(caught: unknown, fallback: string): string {
  if (caught instanceof Error && caught.message.trim()) {
    return caught.message.trim();
  }
  return fallback;
}

export function BookCoverEditor({ bookId, title, onClose, onApplied }: BookCoverEditorProps) {
  const uid = useId();
  const [activeTab, setActiveTab] = useState<EditorTab>("upload");

  // 服务端当前生效封面与历史记录
  const [initialLoading, setInitialLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [current, setCurrent] = useState<BookCoverVersion | null>(null);
  const [history, setHistory] = useState<readonly BookCoverVersion[]>([]);

  // 媒体资产、候选任务与生图服务配置
  const [imageAssets, setImageAssets] = useState<readonly BookMediaAssetItem[]>([]);
  const [mediaListError, setMediaListError] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<readonly CandidateView[]>([]);
  const [providersLoaded, setProvidersLoaded] = useState(false);
  const [providers, setProviders] = useState<readonly PublicMediaProviderConfig[]>([]);

  // 左侧工作台编辑草稿
  const [selectedAssetId, setSelectedAssetId] = useState<string | null>(null);
  const [crop, setCrop] = useState<CoverCrop | null>(null);
  const [cropOrigin, setCropOrigin] = useState<CropOrigin>("auto");
  const [showText, setShowText] = useState(true);
  const [author, setAuthor] = useState("");
  const [naturalDims, setNaturalDims] = useState<ImageDimensions | null>(null);
  const [uploadedDimsByAsset, setUploadedDimsByAsset] = useState<Readonly<Record<string, ImageDimensions>>>({});
  const [imgDecodeError, setImgDecodeError] = useState(false);

  // 本地上传交互状态
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // 生图候选与外发授权确认状态（绝不默认附带正文全文）
  const [promptText, setPromptText] = useState("");
  const [styleText, setStyleText] = useState("");
  const [referenceAssetId, setReferenceAssetId] = useState("");
  const [candidateCount, setCandidateCount] = useState<number>(1);
  const [selectedProviderId, setSelectedProviderId] = useState("");
  const [pendingConfirm, setPendingConfirm] = useState<PendingGenerateConfirmation | null>(null);
  const [submittingGenerate, setSubmittingGenerate] = useState(false);
  const [generateError, setGenerateError] = useState<string | null>(null);
  const [retryingAssetId, setRetryingAssetId] = useState<string | null>(null);
  const [cancellingJobId, setCancellingJobId] = useState<string | null>(null);
  const generateLockRef = useRef(false);
  const prepareBtnRef = useRef<HTMLButtonElement>(null);
  const confirmGenerateBtnRef = useRef<HTMLButtonElement>(null);

  // 应用保存、冲突与历史回退确认状态
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [versionConflict, setVersionConflict] = useState(false);
  const [appliedNotice, setAppliedNotice] = useState<string | null>(null);
  const [pendingRollbackId, setPendingRollbackId] = useState<string | null>(null);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const saveLockRef = useRef(false);
  const continueEditBtnRef = useRef<HTMLButtonElement>(null);

  // 原图 DOM 引用与拖拽裁切会话
  const sourceImgRef = useRef<HTMLImageElement>(null);
  const cropStageWrapperRef = useRef<HTMLDivElement>(null);
  const dragSessionRef = useRef<{
    readonly pointerId: number;
    readonly startX: number;
    readonly startY: number;
    readonly startCrop: CoverCrop;
  } | null>(null);

  const loadSeqRef = useRef(0);

  const hydrateFromCover = useCallback((cover: BookCoverVersion | null) => {
    if (cover) {
      setSelectedAssetId(cover.assetId);
      setCrop(cover.crop);
      setCropOrigin("saved");
      setShowText(cover.showText);
      setAuthor(cover.author);
    } else {
      setSelectedAssetId(null);
      setCrop(null);
      setCropOrigin("auto");
      setShowText(true);
      setAuthor("");
    }
    setNaturalDims(null);
    setImgDecodeError(false);
  }, []);

  const loadAll = useCallback(
    async (options?: { readonly keepDraft?: boolean; readonly signal?: AbortSignal }) => {
      const seq = ++loadSeqRef.current;
      if (!options?.keepDraft) {
        setInitialLoading(true);
      }
      setLoadError(null);
      setMediaListError(null);
      if (!options?.keepDraft) {
        setSaveError(null);
        setVersionConflict(false);
        setPendingRollbackId(null);
      }

      const coverPromise = getBookCoverWithHistory(bookId, options?.signal);
      const assetsPromise = listBookImageAssets(bookId, options?.signal).catch((caught: unknown) => {
        if (!options?.signal?.aborted && seq === loadSeqRef.current) {
          setMediaListError(formatErrorMessage(caught, "读取本书媒体资产列表失败"));
        }
        return [] as readonly BookMediaAssetItem[];
      });
      const jobsPromise = listBookMediaJobs(bookId, options?.signal);
      const providersPromise = listMediaProvidersSafe(options?.signal);

      try {
        const [coverData, assetsData, jobsData, providersData] = await Promise.all([
          coverPromise,
          assetsPromise,
          jobsPromise,
          providersPromise,
        ]);
        if (options?.signal?.aborted || seq !== loadSeqRef.current) return;

        setCurrent(coverData.current);
        setHistory(coverData.history);
        setImageAssets(assetsData);
        const recoveredCandidates = mergeCandidatesFromServer(assetsData, jobsData);
        setCandidates(recoveredCandidates);
        setProvidersLoaded(providersData.loaded);
        setProviders(providersData.providers);

        if (!options?.keepDraft) {
          hydrateFromCover(coverData.current);
          if (
            !coverData.current
            && recoveredCandidates.some((c) => c.status === "queued" || c.status === "running")
          ) {
            setActiveTab("generate");
          }
        }
      } catch (caught) {
        if (options?.signal?.aborted || seq !== loadSeqRef.current) return;
        setLoadError(formatErrorMessage(caught, "读取本书封面信息失败"));
      } finally {
        if (!options?.signal?.aborted && seq === loadSeqRef.current) {
          setInitialLoading(false);
        }
      }
    },
    [bookId, hydrateFromCover],
  );

  // 挂载或切换书籍时重置状态并加载本书数据，杜绝跨书残留
  useEffect(() => {
    const controller = new AbortController();
    setCurrent(null);
    setHistory([]);
    setImageAssets([]);
    setCandidates([]);
    setUploadedDimsByAsset({});
    setUploadError(null);
    setGenerateError(null);
    setSaveError(null);
    setVersionConflict(false);
    setAppliedNotice(null);
    setPendingConfirm(null);
    setPendingRollbackId(null);
    setConfirmingDiscard(false);
    setPromptText("");
    setStyleText("");
    setReferenceAssetId("");
    setCandidateCount(1);
    setSelectedProviderId("");
    setActiveTab("upload");
    hydrateFromCover(null);

    void loadAll({ signal: controller.signal });
    return () => {
      controller.abort();
      loadSeqRef.current += 1;
    };
  }, [bookId, hydrateFromCover, loadAll]);

  // 选中原图鉴权加载
  const originalContentPath = useMemo(
    () => (selectedAssetId ? buildMediaAssetContentUrl(bookId, selectedAssetId) : null),
    [bookId, selectedAssetId],
  );
  const {
    url: resolvedOriginalUrl,
    loading: originalLoading,
    failed: originalFetchFailed,
  } = useAuthorizedMediaState(originalContentPath);

  const selectedAssetMeta = useMemo(
    () => (selectedAssetId ? imageAssets.find((item) => item.assetId === selectedAssetId) ?? null : null),
    [imageAssets, selectedAssetId],
  );

  // 当通过上传头或媒体元数据已知原图宽高时，提前给裁切框提供初始几何参照
  useEffect(() => {
    if (!selectedAssetId) {
      setNaturalDims(null);
      return;
    }
    const uploadedDims = uploadedDimsByAsset[selectedAssetId];
    if (uploadedDims) {
      setNaturalDims((prev) => prev ?? uploadedDims);
      return;
    }
    if (
      selectedAssetMeta
      && typeof selectedAssetMeta.width === "number"
      && selectedAssetMeta.width > 0
      && typeof selectedAssetMeta.height === "number"
      && selectedAssetMeta.height > 0
    ) {
      setNaturalDims((prev) => prev ?? { width: selectedAssetMeta.width!, height: selectedAssetMeta.height! });
    }
  }, [selectedAssetId, selectedAssetMeta, uploadedDimsByAsset]);

  // 原图宽高就绪后初始化或收敛裁切框
  useEffect(() => {
    if (!naturalDims) return;
    setCrop((prev) => {
      if (!prev || cropOrigin === "auto" || prev.width <= 0 || prev.height <= 0) {
        return computeDefaultCoverCrop(naturalDims.width, naturalDims.height);
      }
      return clampCoverCrop(prev, naturalDims.width, naturalDims.height);
    });
  }, [naturalDims, cropOrigin]);

  const activeCrop = useMemo(() => {
    if (naturalDims) {
      return crop && crop.width > 0 && crop.height > 0
        ? clampCoverCrop(crop, naturalDims.width, naturalDims.height)
        : computeDefaultCoverCrop(naturalDims.width, naturalDims.height);
    }
    return crop;
  }, [crop, naturalDims]);

  const handleSourceImageLoad = () => {
    const img = sourceImgRef.current;
    if (!img) return;
    setImgDecodeError(false);
    const width =
      img.naturalWidth > 0
        ? img.naturalWidth
        : uploadedDimsByAsset[selectedAssetId ?? ""]?.width
          ?? selectedAssetMeta?.width
          ?? Math.max(640, (crop?.x ?? 0) + (crop?.width || 640));
    const height =
      img.naturalHeight > 0
        ? img.naturalHeight
        : uploadedDimsByAsset[selectedAssetId ?? ""]?.height
          ?? selectedAssetMeta?.height
          ?? Math.max(960, (crop?.y ?? 0) + (crop?.height || 960));
    setNaturalDims({ width, height });
  };

  const originalUnavailable = Boolean(selectedAssetId && (originalFetchFailed || imgDecodeError));

  // 媒体库中已就绪的图片资产（供直接选用与选作参考图）
  const readyImageAssets = useMemo(
    () => imageAssets.filter((item) => (item.receipt?.status ?? item.status) === "ready" && item.kind === "image"),
    [imageAssets],
  );

  // 可用生图服务筛选
  const requiredCapability = referenceAssetId ? "image-to-image" : "text-to-image";
  const compatibleProviders = useMemo(
    () => providers.filter((p) => p.enabled && p.capabilities.includes(requiredCapability)),
    [providers, requiredCapability],
  );
  const noProviderConfigured = providersLoaded && compatibleProviders.length === 0;

  useEffect(() => {
    if (selectedProviderId && !compatibleProviders.some((p) => p.id === selectedProviderId)) {
      setSelectedProviderId("");
    }
  }, [compatibleProviders, selectedProviderId]);

  // 后台排队中 / 生成中的候选自动轮询真实进度
  const activeCandidateIdsKey = useMemo(
    () =>
      candidates
        .filter((c) => c.status === "queued" || c.status === "running")
        .map((c) => c.assetId)
        .sort()
        .join(","),
    [candidates],
  );
  const activeCandidateCount = useMemo(
    () => candidates.filter((c) => c.status === "queued" || c.status === "running").length,
    [candidates],
  );

  useEffect(() => {
    if (!activeCandidateIdsKey) return;
    const ids = activeCandidateIdsKey.split(",").filter(Boolean);
    let cancelled = false;
    const controller = new AbortController();

    const pollOnce = async () => {
      let becameReady = false;
      await Promise.all(
        ids.map(async (assetId) => {
          try {
            const detail = await getBookMediaAssetDetail(bookId, assetId, controller.signal);
            if (cancelled || controller.signal.aborted) return;
            const nextStatus = detail.receipt?.status ?? detail.asset?.status;
            if (!nextStatus) return;
            if (nextStatus === "ready") {
              becameReady = true;
            }
            setCandidates((prev) =>
              prev.map((item) => {
                if (item.assetId !== assetId) return item;
                return {
                  ...item,
                  status: nextStatus,
                  revision: detail.receipt?.revision ?? detail.asset?.revision ?? item.revision,
                  ...(detail.job?.id || detail.asset?.jobId
                    ? { jobId: detail.job?.id ?? detail.asset?.jobId }
                    : {}),
                  progressPct:
                    nextStatus === "ready"
                      ? 100
                      : typeof detail.job?.progressPct === "number"
                        ? detail.job.progressPct
                        : item.progressPct,
                  stageLabel:
                    typeof detail.job?.stageLabel === "string" ? detail.job.stageLabel : item.stageLabel,
                  ...(detail.asset?.error || detail.receipt?.error || detail.job?.error
                    ? { error: detail.asset?.error ?? detail.receipt?.error ?? detail.job?.error }
                    : {}),
                  updatedAt: Date.now(),
                };
              }),
            );
          } catch {
            // 瞬时网络波动不中断后续轮询，不影响当前已生效封面
          }
        }),
      );
      if (becameReady && !cancelled && !controller.signal.aborted) {
        const latestAssets = await listBookImageAssets(bookId, controller.signal).catch(() => null);
        if (latestAssets && !cancelled && !controller.signal.aborted) {
          setImageAssets(latestAssets);
        }
      }
    };

    const timer = setInterval(() => {
      void pollOnce();
    }, 2_000);

    return () => {
      cancelled = true;
      controller.abort();
      clearInterval(timer);
    };
  }, [activeCandidateIdsKey, bookId]);

  // 未保存草稿变更检测
  const isDirty = useMemo(() => {
    if (initialLoading) return false;
    if (!current) {
      return selectedAssetId !== null || author.trim().length > 0 || showText !== true;
    }
    if (selectedAssetId !== current.assetId) return true;
    if (showText !== current.showText) return true;
    if (author !== current.author) return true;
    if (activeCrop && !cropsEqual(activeCrop, current.crop)) return true;
    return false;
  }, [activeCrop, author, current, initialLoading, selectedAssetId, showText]);

  useEffect(() => {
    if (!isDirty && confirmingDiscard) {
      setConfirmingDiscard(false);
    }
  }, [confirmingDiscard, isDirty]);

  useEffect(() => {
    if (confirmingDiscard) {
      continueEditBtnRef.current?.focus();
    }
  }, [confirmingDiscard]);

  useEffect(() => {
    if (pendingConfirm) {
      confirmGenerateBtnRef.current?.focus();
    }
  }, [pendingConfirm]);

  const selectAssetForEditing = useCallback((assetId: string) => {
    setSelectedAssetId(assetId);
    setNaturalDims(null);
    setCrop(null);
    setCropOrigin("auto");
    setImgDecodeError(false);
    setSaveError(null);
    setVersionConflict(false);
    setAppliedNotice(null);
  }, []);

  // 本地图片上传（校验 PNG/JPEG/WebP 与 8 MiB 后原始二进制直传）
  const handleFilesSelected = async (file: File | undefined | null) => {
    if (!file || uploading) return;
    setUploadError(null);
    setAppliedNotice(null);
    setSaveError(null);
    setUploading(true);
    try {
      const inspected = await validateAndInspectUploadFile(file);
      const { assetId } = await uploadBookCoverOriginal(bookId, file, inspected.mimeType);
      if (inspected.width && inspected.height) {
        setUploadedDimsByAsset((prev) => ({
          ...prev,
          [assetId]: { width: inspected.width!, height: inspected.height! },
        }));
      }
      selectAssetForEditing(assetId);
      const latestAssets = await listBookImageAssets(bookId).catch(() => null);
      if (latestAssets) {
        setImageAssets(latestAssets);
      }
    } catch (caught) {
      setUploadError(formatErrorMessage(caught, "上传本地封面图片失败"));
    } finally {
      setUploading(false);
    }
  };

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null;
    event.target.value = "";
    void handleFilesSelected(file);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragOver(false);
    const file = event.dataTransfer.files?.[0] ?? null;
    void handleFilesSelected(file);
  };

  // 裁切指针拖拽与键盘微调
  const handleCropPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!naturalDims || !activeCrop) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.currentTarget.focus();
    dragSessionRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startCrop: activeCrop,
    };
  };

  const handleCropPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const session = dragSessionRef.current;
    const wrapper = cropStageWrapperRef.current;
    if (!session || session.pointerId !== event.pointerId || !naturalDims || !wrapper) return;
    const rect = wrapper.getBoundingClientRect();
    const scaleX = naturalDims.width / Math.max(1, rect.width);
    const scaleY = naturalDims.height / Math.max(1, rect.height);
    const dx = (event.clientX - session.startX) * scaleX;
    const dy = (event.clientY - session.startY) * scaleY;
    setCropOrigin("manual");
    setAppliedNotice(null);
    setCrop(panCoverCrop(session.startCrop, dx, dy, naturalDims.width, naturalDims.height));
  };

  const handleCropPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragSessionRef.current?.pointerId === event.pointerId) {
      dragSessionRef.current = null;
    }
  };

  const adjustZoom = (nextZoomPct: number) => {
    if (!naturalDims || !activeCrop) return;
    setCropOrigin("manual");
    setAppliedNotice(null);
    setCrop(setCoverCropZoomPercent(activeCrop, nextZoomPct, naturalDims.width, naturalDims.height));
  };

  const resetCropCentered = () => {
    if (!naturalDims) return;
    setCropOrigin("manual");
    setAppliedNotice(null);
    setCrop(computeDefaultCoverCrop(naturalDims.width, naturalDims.height));
  };

  const handleCropKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!naturalDims || !activeCrop) return;
    const step = event.shiftKey ? 40 : 10;
    const currentZoom = getCoverCropZoomPercent(activeCrop, naturalDims.width, naturalDims.height);
    switch (event.key) {
      case "ArrowLeft":
        event.preventDefault();
        setCropOrigin("manual");
        setAppliedNotice(null);
        setCrop(panCoverCrop(activeCrop, -step, 0, naturalDims.width, naturalDims.height));
        break;
      case "ArrowRight":
        event.preventDefault();
        setCropOrigin("manual");
        setAppliedNotice(null);
        setCrop(panCoverCrop(activeCrop, step, 0, naturalDims.width, naturalDims.height));
        break;
      case "ArrowUp":
        event.preventDefault();
        setCropOrigin("manual");
        setAppliedNotice(null);
        setCrop(panCoverCrop(activeCrop, 0, -step, naturalDims.width, naturalDims.height));
        break;
      case "ArrowDown":
        event.preventDefault();
        setCropOrigin("manual");
        setAppliedNotice(null);
        setCrop(panCoverCrop(activeCrop, 0, step, naturalDims.width, naturalDims.height));
        break;
      case "+":
      case "=":
        event.preventDefault();
        adjustZoom(currentZoom + 15);
        break;
      case "-":
      case "_":
        event.preventDefault();
        adjustZoom(currentZoom - 15);
        break;
      case "Home":
      case "0":
        event.preventDefault();
        resetCropCentered();
        break;
      default:
        break;
    }
  };

  const zoomPercent = useMemo(
    () => (naturalDims && activeCrop ? getCoverCropZoomPercent(activeCrop, naturalDims.width, naturalDims.height) : 100),
    [activeCrop, naturalDims],
  );

  // 生图候选：第一步打开外发确认单（展示完整提示词、参考图与张数），第二步作者明确确认后才调用接口
  const handlePrepareGenerate = () => {
    const trimmedPrompt = promptText.trim();
    if (!trimmedPrompt) {
      setGenerateError("请先填写发送给生图模型的画面描述提示词。");
      return;
    }
    if (noProviderConfigured) {
      setGenerateError(
        referenceAssetId
          ? "当前没有已启用且支持「图生图」的媒体服务，请前往设置页配置或取消参考图。"
          : "当前未配置已启用的生图服务，请前往「设置 → 媒体生成」配置后再试。现有封面不受影响。",
      );
      return;
    }
    setGenerateError(null);
    const refAsset = referenceAssetId
      ? readyImageAssets.find((a) => a.assetId === referenceAssetId) ?? null
      : null;
    const chosenProvider = selectedProviderId
      ? compatibleProviders.find((p) => p.id === selectedProviderId) ?? null
      : null;
    setPendingConfirm({
      prompt: trimmedPrompt,
      style: styleText.trim(),
      referenceAssetId,
      referenceTitle: refAsset ? refAsset.title : referenceAssetId ? referenceAssetId : null,
      count: candidateCount,
      providerId: selectedProviderId,
      providerLabel: chosenProvider
        ? `${chosenProvider.name}${chosenProvider.model ? `（${chosenProvider.model}）` : ""}`
        : compatibleProviders[0]
          ? `默认可用服务：${compatibleProviders[0].name}`
          : "系统默认生图服务",
    });
  };

  const handleCancelGenerateConfirm = () => {
    setPendingConfirm(null);
    queueMicrotask(() => prepareBtnRef.current?.focus());
  };

  const handleConfirmAndGenerate = async () => {
    if (!pendingConfirm || generateLockRef.current) return;
    generateLockRef.current = true;
    setSubmittingGenerate(true);
    setGenerateError(null);

    const snapshot = pendingConfirm;
    const batchId = `batch_${Date.now().toString(36)}`;
    const createdItems: CandidateView[] = [];
    const errors: string[] = [];

    try {
      for (let index = 0; index < snapshot.count; index += 1) {
        const candidateTitle =
          snapshot.count > 1
            ? `${title} 封面候选 #${index + 1}`
            : `${title} 封面候选`;
        try {
          const res = await submitCoverCandidateGeneration(bookId, {
            title: candidateTitle,
            prompt: snapshot.prompt,
            ...(snapshot.style ? { style: snapshot.style } : {}),
            ...(snapshot.providerId ? { providerId: snapshot.providerId } : {}),
            ...(snapshot.referenceAssetId ? { referenceAssetId: snapshot.referenceAssetId } : {}),
            subId: `${batchId}_${index + 1}`,
          });
          const assetId = res.asset?.assetId ?? res.receipt?.assetId ?? res.job?.assetId;
          if (assetId) {
            const status = res.receipt?.status ?? res.asset?.status ?? "queued";
            createdItems.push({
              assetId,
              title: res.asset?.title ?? res.receipt?.title ?? candidateTitle,
              status,
              revision: res.receipt?.revision ?? res.asset?.revision ?? 1,
              ...(res.job?.id || res.asset?.jobId ? { jobId: res.job?.id ?? res.asset?.jobId } : {}),
              progressPct:
                status === "ready"
                  ? 100
                  : typeof res.job?.progressPct === "number"
                    ? res.job.progressPct
                    : 0,
              stageLabel: res.job?.stageLabel ?? "已提交生成任务…",
              prompt: snapshot.prompt,
              ...(snapshot.style ? { style: snapshot.style } : {}),
              ...(res.asset?.providerId || snapshot.providerId
                ? { providerId: res.asset?.providerId ?? snapshot.providerId }
                : {}),
              ...(res.asset?.error || res.receipt?.error ? { error: res.asset?.error ?? res.receipt?.error } : {}),
              updatedAt: Date.now() + index,
            });
          }
        } catch (caught) {
          errors.push(formatErrorMessage(caught, `第 ${index + 1} 张候选提交失败`));
        }
      }

      if (createdItems.length > 0) {
        setCandidates((prev) => {
          const nextMap = new Map(prev.map((item) => [item.assetId, item]));
          for (const created of createdItems) {
            nextMap.set(created.assetId, created);
          }
          return [...nextMap.values()].sort((a, b) => b.updatedAt - a.updatedAt);
        });
        setPendingConfirm(null);
        if (createdItems.some((c) => c.status === "ready")) {
          const latestAssets = await listBookImageAssets(bookId).catch(() => null);
          if (latestAssets) setImageAssets(latestAssets);
        }
      }

      if (errors.length > 0) {
        setGenerateError(errors.join("；"));
      }
    } finally {
      generateLockRef.current = false;
      setSubmittingGenerate(false);
    }
  };

  const handleRetryCandidate = async (assetId: string) => {
    if (retryingAssetId) return;
    setRetryingAssetId(assetId);
    setGenerateError(null);
    try {
      const res = await retryBookCoverCandidate(bookId, assetId, selectedProviderId || undefined);
      const nextStatus = res.receipt?.status ?? res.asset?.status ?? "queued";
      setCandidates((prev) =>
        prev.map((item) =>
          item.assetId === assetId
            ? {
                ...item,
                status: nextStatus,
                revision: res.receipt?.revision ?? res.asset?.revision ?? item.revision,
                ...(res.job?.id || res.asset?.jobId ? { jobId: res.job?.id ?? res.asset?.jobId } : {}),
                progressPct: typeof res.job?.progressPct === "number" ? res.job.progressPct : 0,
                stageLabel: res.job?.stageLabel ?? "正在重新生成…",
                error: undefined,
                updatedAt: Date.now(),
              }
            : item,
        ),
      );
      if (nextStatus === "ready") {
        const latestAssets = await listBookImageAssets(bookId).catch(() => null);
        if (latestAssets) setImageAssets(latestAssets);
      }
    } catch (caught) {
      setGenerateError(formatErrorMessage(caught, "重试生成失败"));
    } finally {
      setRetryingAssetId(null);
    }
  };

  const handleCancelJob = async (jobId: string, assetId: string) => {
    if (cancellingJobId) return;
    setCancellingJobId(jobId);
    try {
      await cancelBookMediaJob(bookId, jobId);
      setCandidates((prev) =>
        prev.map((item) =>
          item.assetId === assetId
            ? { ...item, status: "cancelled", stageLabel: "已取消", updatedAt: Date.now() }
            : item,
        ),
      );
    } catch (caught) {
      setGenerateError(formatErrorMessage(caught, "取消生成任务失败"));
    } finally {
      setCancellingJobId(null);
    }
  };

  // 应用当前草稿封面（Canvas 裁切不叠字 JPEG dataURL + PUT /api/books/:bookId/cover）
  const canReuseExistingThumbnailWithoutCanvas = Boolean(
    current
    && selectedAssetId === current.assetId
    && (!activeCrop || cropsEqual(activeCrop, current.crop))
    && isValidCoverThumbnailDataUrl(current.thumbnail),
  );

  const canApplyDraft = Boolean(
    !initialLoading
    && !saving
    && !uploading
    && selectedAssetId
    && ((Boolean(resolvedOriginalUrl) && Boolean(naturalDims) && Boolean(activeCrop) && !originalUnavailable)
      || canReuseExistingThumbnailWithoutCanvas),
  );

  const commitAppliedCover = async (saved: BookCoverVersion, notice: string) => {
    setCurrent(saved);
    hydrateFromCover(saved);
    setConfirmingDiscard(false);
    setPendingRollbackId(null);
    setVersionConflict(false);
    setSaveError(null);
    setAppliedNotice(notice);

    // 同步回读历史记录，确保版本链与服务端权威状态一致
    try {
      const refreshed = await getBookCoverWithHistory(bookId);
      const authoritative = refreshed.current ?? saved;
      setCurrent(authoritative);
      hydrateFromCover(authoritative);
      setHistory(refreshed.history);
    } catch {
      setHistory((prev) => [saved, ...prev.filter((item) => item.id !== saved.id)]);
    }

    onApplied();
  };

  const handleApplyDraft = async () => {
    if (!selectedAssetId || saveLockRef.current) return;
    saveLockRef.current = true;
    setSaving(true);
    setSaveError(null);
    setVersionConflict(false);
    setAppliedNotice(null);

    try {
      let thumbnailDataUrl: string;
      let finalCrop: CoverCrop;

      const img = sourceImgRef.current;
      if (img && resolvedOriginalUrl && naturalDims && activeCrop && !originalUnavailable) {
        finalCrop = clampCoverCrop(activeCrop, naturalDims.width, naturalDims.height);
        const rendered = renderCoverThumbnailDataUrl(img, naturalDims.width, naturalDims.height, finalCrop);
        thumbnailDataUrl = rendered.dataUrl;
      } else if (current && canReuseExistingThumbnailWithoutCanvas) {
        finalCrop = current.crop;
        thumbnailDataUrl = current.thumbnail;
      } else {
        throw new Error("封面原图尚未加载就绪，请等待原图加载完成或重新选择有效图片。");
      }

      const res = await putBookCover(bookId, {
        assetId: selectedAssetId,
        thumbnail: thumbnailDataUrl,
        showText,
        author: author.trim(),
        crop: finalCrop,
        expectedId: current?.id ?? null,
      });
      await commitAppliedCover(res.current, "书封已应用并保存至本书封面历史。");
    } catch (caught) {
      if (isCoverVersionConflictError(caught)) {
        setVersionConflict(true);
      }
      setSaveError(formatErrorMessage(caught, "应用封面失败"));
    } finally {
      saveLockRef.current = false;
      setSaving(false);
    }
  };

  // 历史版本回退：同样通过 PUT /api/books/:bookId/cover 提交该历史项字段与当前 expectedId
  const handleConfirmRollback = async (target: BookCoverVersion) => {
    if (saveLockRef.current) return;
    saveLockRef.current = true;
    setSaving(true);
    setSaveError(null);
    setVersionConflict(false);
    setAppliedNotice(null);

    try {
      const res = await putBookCover(bookId, {
        assetId: target.assetId,
        thumbnail: target.thumbnail,
        showText: target.showText,
        author: target.author,
        crop: target.crop,
        expectedId: current?.id ?? null,
      });
      await commitAppliedCover(res.current, "已回退至所选历史封面。");
    } catch (caught) {
      if (isCoverVersionConflictError(caught)) {
        setVersionConflict(true);
      }
      setSaveError(formatErrorMessage(caught, "回退历史封面失败"));
    } finally {
      saveLockRef.current = false;
      setSaving(false);
    }
  };

  const handleLoadHistoryToDraft = (target: BookCoverVersion) => {
    setSelectedAssetId(target.assetId);
    setCrop(target.crop);
    setCropOrigin("saved");
    setShowText(target.showText);
    setAuthor(target.author);
    setNaturalDims(null);
    setImgDecodeError(false);
    setPendingRollbackId(null);
    setAppliedNotice(null);
    setSaveError(null);
  };

  // 关闭请求与未保存变更内联确认（禁止使用 window.confirm）
  const requestClose = useCallback(() => {
    if (saving || uploading || submittingGenerate) return;
    if (isDirty) {
      setConfirmingDiscard(true);
      return;
    }
    onClose();
  }, [isDirty, onClose, saving, submittingGenerate, uploading]);

  const trimmedAuthor = author.trim();
  const displayBookTitle = title.trim().replace(/^《(.*)》$/u, "$1") || "未命名作品";

  return (
    <Dialog
      open={true}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) requestClose();
      }}
    >
      <DialogContent
        data-testid="book-cover-editor"
        showCloseButton={false}
        className="flex max-h-[92vh] w-full max-w-[calc(100%-1.5rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl"
        onInteractOutside={(event) => {
          if (isDirty || saving || uploading || submittingGenerate || pendingConfirm) {
            event.preventDefault();
            if (isDirty && !saving && !uploading && !submittingGenerate && !pendingConfirm) {
              setConfirmingDiscard(true);
            }
          }
        }}
        onEscapeKeyDown={(event) => {
          if (saving || uploading || submittingGenerate) {
            event.preventDefault();
            return;
          }
          if (pendingConfirm) {
            event.preventDefault();
            handleCancelGenerateConfirm();
            return;
          }
          if (pendingRollbackId) {
            event.preventDefault();
            setPendingRollbackId(null);
            return;
          }
          if (confirmingDiscard) {
            event.preventDefault();
            setConfirmingDiscard(false);
            return;
          }
          if (isDirty) {
            event.preventDefault();
            setConfirmingDiscard(true);
          }
        }}
      >
        {/* 顶栏 */}
        <DialogHeader className="flex-row items-start justify-between gap-3 border-b border-border/70 px-5 py-4">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <DialogTitle className="nf-display text-lg">编辑书封</DialogTitle>
              <Badge variant="outline" className="max-w-64 truncate text-2xs">
                《{displayBookTitle}》
              </Badge>
              {current ? (
                <Badge variant="secondary" className="text-2xs">已有生效封面</Badge>
              ) : (
                <Badge variant="outline" className="text-2xs">默认主题题签</Badge>
              )}
              {activeCandidateCount > 0 ? (
                <Badge variant="secondary" className="gap-1 text-2xs tabular-nums">
                  <Loader2 className="size-3 animate-spin motion-reduce:animate-none" />
                  后台生成中 {activeCandidateCount}
                </Badge>
              ) : null}
            </div>
            <DialogDescription className="text-xs">
              支持本地图片直传、媒体资产复用与受控生图候选；缩略图按 2:3 纯画面裁切保存，书名与作者名独立排版。
            </DialogDescription>
          </div>
          <Button
            variant="ghost"
            size="sm"
            className="min-h-8 shrink-0"
            disabled={saving || uploading || submittingGenerate}
            onClick={requestClose}
            aria-label="关闭书封编辑器"
          >
            关闭
          </Button>
        </DialogHeader>

        {/* 主体区 */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {loadError ? (
            <Alert className="mb-4 border-destructive/30">
              <AlertTitle className="text-destructive">读取本书封面失败</AlertTitle>
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>{loadError}</span>
                <Button
                  variant="outline"
                  size="sm"
                  className="min-h-8"
                  onClick={() => void loadAll()}
                >
                  <RefreshCw className="mr-1.5 size-3.5" />
                  重新加载
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}

          <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1.06fr)_minmax(0,1fr)]">
            {/* 左栏：原图裁切台 + 2:3 实装书封预览 + 书名署名排版开关 */}
            <section
              aria-label="封面裁切与实装预览"
              className="flex flex-col gap-4 rounded-xl p-4"
              style={{
                background: "var(--nf-subsurface)",
                borderRadius: "var(--nf-card-radius)",
              }}
            >
              <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-[minmax(0,1fr)_10.5rem]">
                {/* 原图 2:3 交互裁切框 */}
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                      <Crop className="size-3.5 text-primary" />
                      原图裁切（2:3）
                    </span>
                    {naturalDims && activeCrop ? (
                      <span className="text-2xs text-muted-foreground tabular-nums" data-testid="crop-pixel-readout">
                        {activeCrop.width}×{activeCrop.height} px · ({activeCrop.x}, {activeCrop.y})
                      </span>
                    ) : null}
                  </div>

                  <div className="flex min-h-64 items-center justify-center rounded-lg bg-background/70 p-3">
                    {!selectedAssetId ? (
                      <div className="space-y-1.5 px-3 py-8 text-center text-xs text-muted-foreground">
                        <ImageIcon className="mx-auto size-7 opacity-60" />
                        <p className="font-medium text-foreground">尚未选择封面底图</p>
                        <p>从右侧上传本地图片、选用本书媒体资产或生成候选图；未设置底图时书架保留主题题签。</p>
                      </div>
                    ) : originalLoading ? (
                      <div className="flex flex-col items-center gap-2 py-10 text-xs text-muted-foreground">
                        <Loader2 className="size-5 animate-spin motion-reduce:animate-none" />
                        <span>正在读取受保护原图…</span>
                      </div>
                    ) : originalUnavailable || !resolvedOriginalUrl ? (
                      <div
                        className="space-y-2 px-3 py-6 text-center text-xs"
                        data-testid="cover-original-unavailable"
                      >
                        <AlertTriangle className="mx-auto size-6 text-destructive" />
                        <p className="font-medium text-destructive">封面原图加载失败或资产已失效</p>
                        <p className="text-muted-foreground">
                          可从右侧重新上传图片、改选其他可用资产，或在「历史版本」中回退。
                        </p>
                      </div>
                    ) : (
                      <div
                        ref={cropStageWrapperRef}
                        className="relative inline-block max-h-72 max-w-full overflow-hidden rounded select-none"
                      >
                        <img
                          ref={sourceImgRef}
                          src={resolvedOriginalUrl}
                          alt={`《${displayBookTitle}》封面原图`}
                          data-testid="cover-source-image"
                          className="block max-h-72 w-auto max-w-full select-none"
                          draggable={false}
                          onLoad={handleSourceImageLoad}
                          onError={() => setImgDecodeError(true)}
                        />
                        {naturalDims && activeCrop ? (
                          <div
                            role="group"
                            tabIndex={0}
                            data-testid="cover-crop-box"
                            aria-label="原图裁切框，按方向键微调位置，加减号缩放，Home 键居中复位"
                            onPointerDown={handleCropPointerDown}
                            onPointerMove={handleCropPointerMove}
                            onPointerUp={handleCropPointerUp}
                            onPointerCancel={handleCropPointerUp}
                            onKeyDown={handleCropKeyDown}
                            className="absolute cursor-grab touch-none outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 active:cursor-grabbing"
                            style={{
                              left: `${(activeCrop.x / naturalDims.width) * 100}%`,
                              top: `${(activeCrop.y / naturalDims.height) * 100}%`,
                              width: `${(activeCrop.width / naturalDims.width) * 100}%`,
                              height: `${(activeCrop.height / naturalDims.height) * 100}%`,
                              border: "2px solid var(--primary)",
                              boxShadow: "0 0 0 9999px color-mix(in srgb, var(--background) 64%, transparent)",
                            }}
                          >
                            {/* 三分构图辅助线 */}
                            <span
                              aria-hidden="true"
                              className="pointer-events-none absolute inset-x-0 top-1/3 border-t border-dashed"
                              style={{ borderColor: "color-mix(in srgb, var(--primary-foreground) 45%, transparent)" }}
                            />
                            <span
                              aria-hidden="true"
                              className="pointer-events-none absolute inset-x-0 top-2/3 border-t border-dashed"
                              style={{ borderColor: "color-mix(in srgb, var(--primary-foreground) 45%, transparent)" }}
                            />
                          </div>
                        ) : null}
                      </div>
                    )}
                  </div>

                  {/* 缩放与居中控制条（所有按钮热区 ≥ 32px） */}
                  {selectedAssetId && naturalDims && activeCrop && !originalUnavailable ? (
                    <div className="flex flex-wrap items-center gap-2 pt-0.5">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-8 min-w-8 px-2"
                        aria-label="缩小裁切倍率"
                        disabled={zoomPercent <= 100}
                        onClick={() => adjustZoom(zoomPercent - 15)}
                      >
                        <Minus className="size-3.5" />
                      </Button>
                      <input
                        type="range"
                        aria-label="裁切缩放"
                        min={100}
                        max={300}
                        step={5}
                        value={zoomPercent}
                        onChange={(event) => adjustZoom(Number(event.target.value))}
                        className="h-8 min-w-24 flex-1 cursor-pointer accent-primary"
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-8 min-w-8 px-2"
                        aria-label="放大裁切倍率"
                        disabled={zoomPercent >= 300}
                        onClick={() => adjustZoom(zoomPercent + 15)}
                      >
                        <Plus className="size-3.5" />
                      </Button>
                      <span className="w-11 text-right text-2xs text-muted-foreground tabular-nums">
                        {zoomPercent}%
                      </span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="min-h-8 px-2.5 text-xs"
                        onClick={resetCropCentered}
                      >
                        <RotateCcw className="mr-1 size-3.5" />
                        居中复位
                      </Button>
                    </div>
                  ) : null}
                </div>

                {/* 2:3 书封成稿预览（纯画面 + 独立排版叠字层） */}
                <div className="flex flex-col items-center gap-2 sm:items-stretch">
                  <span className="text-xs font-medium text-foreground">书封预览</span>
                  <div
                    data-testid="cover-live-preview"
                    className="relative mx-auto aspect-[2/3] w-40 overflow-hidden shadow-sm sm:w-full"
                    style={{
                      borderRadius: "var(--radius-sm)",
                      border: "1px solid var(--nf-cover-border)",
                      backgroundColor: "var(--nf-cover-bg)",
                      backgroundImage: "var(--nf-cover-pattern)",
                      backgroundSize: "var(--nf-cover-pattern-size)",
                    }}
                  >
                    {resolvedOriginalUrl && naturalDims && activeCrop && !originalUnavailable ? (
                      <img
                        src={resolvedOriginalUrl}
                        alt="裁切后封面画面预览"
                        className="pointer-events-none absolute max-w-none select-none"
                        style={{
                          width: `${(naturalDims.width / activeCrop.width) * 100}%`,
                          height: `${(naturalDims.height / activeCrop.height) * 100}%`,
                          left: `-${(activeCrop.x / activeCrop.width) * 100}%`,
                          top: `-${(activeCrop.y / activeCrop.height) * 100}%`,
                        }}
                      />
                    ) : current && selectedAssetId === current.assetId && current.thumbnail ? (
                      <img
                        src={current.thumbnail}
                        alt="已保存封面缩略图预览"
                        className="size-full object-cover"
                      />
                    ) : null}

                    {/* 书脊压线 */}
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-y-0 left-[8%] w-px"
                      style={{ background: "var(--nf-cover-spine)" }}
                    />

                    {/* 无图且关闭叠字时保留主题默认题签；开启叠字时展示书名与作者名独立排版 */}
                    {!selectedAssetId && !showText ? (
                      <div className="flex justify-center pt-[14%]">
                        <span
                          className="nf-book-cover__slip"
                          data-title={coverTitle(displayBookTitle)}
                        />
                      </div>
                    ) : null}

                    {showText ? (
                      <div
                        data-testid="cover-typography-overlay"
                        className="pointer-events-none absolute inset-0 flex flex-col justify-between p-3"
                      >
                        <div className="ml-auto flex max-h-[76%] items-start">
                          <div
                            className="max-h-full overflow-hidden px-2 py-2.5 shadow-xs"
                            style={{
                              borderRadius: "var(--radius-sm)",
                              border: "1px solid var(--nf-cover-slip-border)",
                              background: "color-mix(in srgb, var(--nf-cover-slip-bg) 92%, transparent)",
                              color: "var(--nf-cover-slip-ink)",
                              fontFamily: "var(--font-cover)",
                              fontWeight: "var(--font-cover-weight)",
                            }}
                          >
                            <p
                              className="line-clamp-2 text-sm leading-snug tracking-wide break-words"
                              title={displayBookTitle}
                            >
                              {displayBookTitle}
                            </p>
                          </div>
                        </div>

                        {trimmedAuthor ? (
                          <div
                            data-testid="cover-preview-author"
                            className="self-end truncate rounded px-2 py-0.5 text-2xs max-w-full"
                            style={{
                              border: "1px solid var(--nf-cover-slip-border)",
                              background: "color-mix(in srgb, var(--nf-cover-slip-bg) 90%, transparent)",
                              color: "var(--nf-cover-slip-ink)",
                              fontFamily: "var(--font-cover)",
                            }}
                            title={trimmedAuthor}
                          >
                            {trimmedAuthor} 著
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                  <p className="text-2xs leading-relaxed text-muted-foreground">
                    保存的缩略图不含叠字，方便随时修改署名或切换无字画封。
                  </p>
                </div>
              </div>

              {/* 书名与作者名独立排版设置 */}
              <div className="grid grid-cols-1 gap-3 rounded-lg bg-background/80 p-3.5 sm:grid-cols-2">
                <div className="flex items-start justify-between gap-3">
                  <div className="space-y-0.5">
                    <label
                      htmlFor={`${uid}-show-text`}
                      className="cursor-pointer text-sm font-medium text-foreground"
                      onClick={() => {
                        setShowText((prev) => !prev);
                        setAppliedNotice(null);
                      }}
                    >
                      叠加书名与作者名
                    </label>
                    <p className="text-2xs text-muted-foreground">
                      已有美术字标题的成品封面可关闭叠字。
                    </p>
                  </div>
                  <div className="flex min-h-8 items-center">
                    <Switch
                      checked={showText}
                      aria-label="叠加书名与作者名"
                      onCheckedChange={(checked) => {
                        setShowText(checked);
                        setAppliedNotice(null);
                      }}
                    />
                  </div>
                </div>

                <Field>
                  <FieldLabel htmlFor={`${uid}-author`}>作者署名</FieldLabel>
                  <Input
                    id={`${uid}-author`}
                    value={author}
                    maxLength={80}
                    placeholder="输入封面署名（留空则不显示署名）"
                    onChange={(event) => {
                      setAuthor(event.target.value);
                      setAppliedNotice(null);
                    }}
                  />
                </Field>
              </div>
            </section>

            {/* 右栏：本地上传 / 媒体库 / 生成候选 / 历史版本 */}
            <section aria-label="封面素材来源与历史版本" className="flex min-h-0 flex-col">
              <Tabs
                value={activeTab}
                onValueChange={(value) => setActiveTab(value as EditorTab)}
                className="flex flex-1 flex-col gap-3"
              >
                <TabsList className="grid h-auto min-h-9 w-full grid-cols-4 p-1">
                  <TabsTrigger value="upload" className="min-h-8 text-xs">
                    本地上传
                  </TabsTrigger>
                  <TabsTrigger value="library" className="min-h-8 text-xs tabular-nums">
                    媒体库{readyImageAssets.length > 0 ? ` (${readyImageAssets.length})` : ""}
                  </TabsTrigger>
                  <TabsTrigger value="generate" className="min-h-8 text-xs tabular-nums">
                    生成候选{activeCandidateCount > 0 ? ` (${activeCandidateCount})` : ""}
                  </TabsTrigger>
                  <TabsTrigger value="history" className="min-h-8 text-xs tabular-nums">
                    历史版本{history.length > 0 ? ` (${history.length})` : ""}
                  </TabsTrigger>
                </TabsList>

                {/* Tab 1: 本地上传 */}
                <TabsContent value="upload" className="space-y-3">
                  <input
                    ref={fileInputRef}
                    id={`${uid}-file-input`}
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    aria-label="上传本地封面图片"
                    className="sr-only"
                    disabled={uploading}
                    onChange={handleFileInputChange}
                  />
                  <div
                    onDragOver={(event) => {
                      event.preventDefault();
                      if (!uploading) setDragOver(true);
                    }}
                    onDragLeave={() => setDragOver(false)}
                    onDrop={handleDrop}
                    className={cn(
                      "flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed px-4 py-8 text-center transition-colors motion-reduce:transition-none",
                      dragOver ? "border-primary bg-accent/50" : "border-border bg-card/60",
                    )}
                  >
                    <div className="flex size-11 items-center justify-center rounded-full bg-muted text-primary">
                      {uploading ? (
                        <Loader2 className="size-5 animate-spin motion-reduce:animate-none" />
                      ) : (
                        <Upload className="size-5" />
                      )}
                    </div>
                    <div className="space-y-1">
                      <p className="text-sm font-medium text-foreground">
                        {uploading ? "正在上传原图至本书媒体库…" : "拖入封面原图，或从本机选择文件"}
                      </p>
                      <p className="text-xs text-muted-foreground tabular-nums">
                        支持 PNG、JPEG、WebP 格式，单张最大 8 MiB；建议竖版比例接近 2:3。
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-9"
                      disabled={uploading}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <ImagePlus className="mr-1.5 size-4" />
                      {uploading ? "上传中…" : "选择本地图片"}
                    </Button>
                  </div>

                  {uploadError ? (
                    <Alert className="border-destructive/30" data-testid="cover-upload-error">
                      <AlertTitle className="text-destructive">上传未成功</AlertTitle>
                      <AlertDescription>{uploadError}</AlertDescription>
                    </Alert>
                  ) : null}
                </TabsContent>

                {/* Tab 2: 本书媒体资产库 */}
                <TabsContent value="library" className="space-y-3">
                  {mediaListError ? (
                    <Alert className="border-destructive/30">
                      <AlertTitle className="text-destructive">媒体列表读取异常</AlertTitle>
                      <AlertDescription>{mediaListError}</AlertDescription>
                    </Alert>
                  ) : null}

                  {readyImageAssets.length === 0 ? (
                    <div className="space-y-2 rounded-xl border border-dashed border-border bg-card/50 px-4 py-8 text-center text-xs text-muted-foreground">
                      <p className="font-medium text-foreground">本书媒体库暂无可用图片资产</p>
                      <p>上传本地图片或生成封面候选后，资产会自动归入本书媒体库供复用。</p>
                      <div className="flex justify-center gap-2 pt-2">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-8"
                          onClick={() => setActiveTab("upload")}
                        >
                          去本地上传
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-8"
                          onClick={() => setActiveTab("generate")}
                        >
                          去生成候选
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="grid max-h-96 grid-cols-1 gap-2.5 overflow-y-auto pr-1 sm:grid-cols-2">
                      {readyImageAssets.map((asset) => {
                        const isSelected = selectedAssetId === asset.assetId;
                        return (
                          <div
                            key={asset.assetId}
                            data-testid={`library-asset-${asset.assetId}`}
                            className={cn(
                              "flex gap-3 rounded-lg border p-2.5 transition-colors motion-reduce:transition-none",
                              isSelected ? "border-primary bg-accent/40" : "border-border/80 bg-card/70",
                            )}
                          >
                            <AuthorizedAssetThumb
                              bookId={bookId}
                              assetId={asset.assetId}
                              alt={asset.title}
                              className="aspect-[2/3] w-14 shrink-0"
                            />
                            <div className="flex min-w-0 flex-1 flex-col justify-between gap-1.5">
                              <div className="space-y-0.5">
                                <p className="truncate text-xs font-medium text-foreground" title={asset.title}>
                                  {asset.title}
                                </p>
                                <p className="text-2xs text-muted-foreground tabular-nums">
                                  {asset.width && asset.height
                                    ? `${asset.width}×${asset.height}`
                                    : asset.protocol === "author-upload"
                                      ? "本地上传"
                                      : asset.model || "媒体资产"}
                                </p>
                              </div>
                              <div className="flex flex-wrap gap-1.5">
                                <Button
                                  type="button"
                                  variant={isSelected ? "secondary" : "outline"}
                                  size="sm"
                                  className="min-h-8 px-2.5 text-xs"
                                  onClick={() => selectAssetForEditing(asset.assetId)}
                                >
                                  {isSelected ? "当前选用" : "选用裁切"}
                                </Button>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  className="min-h-8 px-2 text-2xs"
                                  onClick={() => {
                                    setReferenceAssetId(asset.assetId);
                                    setActiveTab("generate");
                                  }}
                                >
                                  作参考图
                                </Button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </TabsContent>

                {/* Tab 3: 生成授权候选 + 真实进度 + 重进恢复 + 失败重试 */}
                <TabsContent value="generate" className="space-y-3">
                  {noProviderConfigured ? (
                    <Alert data-testid="no-media-provider-alert">
                      <AlertTitle>尚未配置可用生图服务</AlertTitle>
                      <AlertDescription>
                        {referenceAssetId
                          ? "当前没有已启用且支持参考图（图生图）的服务，可改为「不使用参考图」或前往「设置 → 媒体生成」开启对应能力。"
                          : "请前往「设置 → 媒体生成」启用至少一个图像生成服务。当前已应用的书封不受任何影响。"}
                      </AlertDescription>
                    </Alert>
                  ) : null}

                  {!pendingConfirm ? (
                    <div className="space-y-3 rounded-xl border border-border/80 bg-card/70 p-3.5">
                      <Field>
                        <FieldLabel htmlFor={`${uid}-prompt`}>画面提示词</FieldLabel>
                        <Textarea
                          id={`${uid}-prompt`}
                          rows={3}
                          value={promptText}
                          maxLength={4000}
                          placeholder={`例如：雨夜雾港灯塔，深蓝海面映出暖黄灯光，留出右上角题签空白，网文书籍封面构图`}
                          onChange={(event) => {
                            setPromptText(event.target.value);
                            setGenerateError(null);
                          }}
                        />
                        <FieldDescription className="text-2xs">
                          隐私保护：不会默认外发章节正文或设定全文；仅在下一步确认后发送你填写的提示词与所选参考图。
                        </FieldDescription>
                      </Field>

                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <Field>
                          <FieldLabel htmlFor={`${uid}-style`}>画风补充（可选）</FieldLabel>
                          <Input
                            id={`${uid}-style`}
                            value={styleText}
                            maxLength={200}
                            placeholder="如：东方水墨 / 厚涂插画 / 宋刻古籍"
                            onChange={(event) => setStyleText(event.target.value)}
                          />
                        </Field>

                        <Field>
                          <FieldLabel htmlFor={`${uid}-ref-asset`}>参考图（可选）</FieldLabel>
                          <select
                            id={`${uid}-ref-asset`}
                            aria-label="参考图"
                            value={referenceAssetId}
                            onChange={(event) => {
                              setReferenceAssetId(event.target.value);
                              setGenerateError(null);
                            }}
                            className="min-h-9 w-full rounded-md border border-input bg-background px-3 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <option value="">不使用参考图（纯文生图）</option>
                            {readyImageAssets.map((asset) => (
                              <option key={asset.assetId} value={asset.assetId}>
                                {asset.title}
                              </option>
                            ))}
                          </select>
                        </Field>
                      </div>

                      {referenceAssetId ? (
                        <div className="flex items-center gap-2.5 rounded-lg bg-muted/50 p-2 text-xs">
                          <AuthorizedAssetThumb
                            bookId={bookId}
                            assetId={referenceAssetId}
                            alt="已选参考图"
                            className="size-10 shrink-0"
                          />
                          <span className="min-w-0 flex-1 truncate text-muted-foreground">
                            参考图：{readyImageAssets.find((a) => a.assetId === referenceAssetId)?.title ?? referenceAssetId}
                          </span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="min-h-8 px-2 text-2xs"
                            onClick={() => setReferenceAssetId("")}
                          >
                            移除
                          </Button>
                        </div>
                      ) : null}

                      <div className="flex flex-wrap items-end justify-between gap-3">
                        <div className="space-y-1">
                          <span className="block text-xs font-medium text-foreground">生成张数</span>
                          <div
                            role="radiogroup"
                            aria-label="候选生成张数"
                            className="inline-flex rounded-lg bg-muted p-0.5"
                          >
                            {CANDIDATE_COUNTS.map((num) => {
                              const active = candidateCount === num;
                              return (
                                <button
                                  key={num}
                                  type="button"
                                  role="radio"
                                  aria-checked={active}
                                  onClick={() => setCandidateCount(num)}
                                  className={cn(
                                    "min-h-8 min-w-12 rounded-md px-2.5 text-xs font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                                    active
                                      ? "bg-background text-foreground shadow-xs"
                                      : "text-muted-foreground hover:text-foreground",
                                  )}
                                >
                                  {num} 张
                                </button>
                              );
                            })}
                          </div>
                        </div>

                        {compatibleProviders.length > 1 ? (
                          <div className="min-w-40 flex-1 space-y-1">
                            <label htmlFor={`${uid}-provider`} className="block text-xs font-medium text-foreground">
                              生图服务
                            </label>
                            <select
                              id={`${uid}-provider`}
                              aria-label="生图服务"
                              value={selectedProviderId}
                              onChange={(event) => setSelectedProviderId(event.target.value)}
                              className="min-h-9 w-full rounded-md border border-input bg-background px-3 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            >
                              <option value="">默认（{compatibleProviders[0]!.name}）</option>
                              {compatibleProviders.map((provider) => (
                                <option key={provider.id} value={provider.id}>
                                  {provider.name}{provider.model ? ` · ${provider.model}` : ""}
                                </option>
                              ))}
                            </select>
                          </div>
                        ) : null}

                        <Button
                          ref={prepareBtnRef}
                          type="button"
                          variant="outline"
                          className="min-h-9"
                          disabled={noProviderConfigured || submittingGenerate}
                          onClick={handlePrepareGenerate}
                        >
                          <Sparkles className="mr-1.5 size-4 text-primary" />
                          核对外发内容…
                        </Button>
                      </div>
                    </div>
                  ) : (
                    /* 生成前显式授权确认面板 */
                    <div
                      role="region"
                      aria-label="外发生图确认单"
                      data-testid="generate-authorization-confirm"
                      className="space-y-3 rounded-xl border border-primary/50 bg-card p-4 shadow-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <h4 className="text-sm font-semibold text-foreground">确认外发给生图模型的内容</h4>
                        <Badge variant="outline" className="text-2xs tabular-nums">
                          共 {pendingConfirm.count} 张
                        </Badge>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        以下为即将外发给生图服务的完整信息（未附带小说章节正文）：
                      </p>

                      <dl className="space-y-2 rounded-lg bg-muted/50 p-3 text-xs">
                        <div>
                          <dt className="font-medium text-muted-foreground">发送提示词</dt>
                          <dd className="mt-0.5 whitespace-pre-wrap break-words text-foreground" data-testid="confirm-prompt-preview">
                            {pendingConfirm.prompt}
                          </dd>
                        </div>
                        {pendingConfirm.style ? (
                          <div>
                            <dt className="font-medium text-muted-foreground">画风参数</dt>
                            <dd className="mt-0.5 text-foreground">{pendingConfirm.style}</dd>
                          </div>
                        ) : null}
                        <div className="grid grid-cols-1 gap-2 pt-1 sm:grid-cols-3">
                          <div>
                            <dt className="font-medium text-muted-foreground">参考图</dt>
                            <dd className="mt-0.5 text-foreground" data-testid="confirm-reference-preview">
                              {pendingConfirm.referenceTitle ? pendingConfirm.referenceTitle : "无（纯文生图）"}
                            </dd>
                          </div>
                          <div>
                            <dt className="font-medium text-muted-foreground">候选张数</dt>
                            <dd className="mt-0.5 text-foreground tabular-nums" data-testid="confirm-count-preview">
                              {pendingConfirm.count} 张（比例 2:3）
                            </dd>
                          </div>
                          <div>
                            <dt className="font-medium text-muted-foreground">目标服务</dt>
                            <dd className="mt-0.5 truncate text-foreground" title={pendingConfirm.providerLabel}>
                              {pendingConfirm.providerLabel}
                            </dd>
                          </div>
                        </div>
                      </dl>

                      <div className="flex flex-wrap justify-end gap-2">
                        <Button
                          type="button"
                          variant="outline"
                          className="min-h-9"
                          disabled={submittingGenerate}
                          onClick={handleCancelGenerateConfirm}
                        >
                          返回修改
                        </Button>
                        <Button
                          ref={confirmGenerateBtnRef}
                          type="button"
                          className="min-h-9"
                          disabled={submittingGenerate}
                          onClick={() => void handleConfirmAndGenerate()}
                        >
                          {submittingGenerate ? (
                            <>
                              <Loader2 className="mr-1.5 size-4 animate-spin motion-reduce:animate-none" />
                              正在提交生成…
                            </>
                          ) : (
                            "确认外发并生成"
                          )}
                        </Button>
                      </div>
                    </div>
                  )}

                  {generateError ? (
                    <Alert className="border-destructive/30" data-testid="cover-generate-error">
                      <AlertTitle className="text-destructive">生成请求提示</AlertTitle>
                      <AlertDescription>{generateError}</AlertDescription>
                    </Alert>
                  ) : null}

                  {/* 候选进度与结果列表（含重进恢复项） */}
                  {candidates.length > 0 ? (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between text-xs text-muted-foreground">
                        <span className="font-medium text-foreground">本书封面候选</span>
                        <span>生成期间可关闭窗口，重进后自动找回</span>
                      </div>
                      <div className="max-h-64 space-y-2 overflow-y-auto pr-1">
                        {candidates.map((cand) => {
                          const isActive = cand.status === "queued" || cand.status === "running";
                          const isFailed = cand.status === "failed" || cand.status === "cancelled";
                          const isReady = cand.status === "ready";
                          const isSelected = selectedAssetId === cand.assetId;
                          return (
                            <div
                              key={cand.assetId}
                              data-testid={`cover-candidate-${cand.assetId}`}
                              className={cn(
                                "rounded-lg border p-2.5 text-xs",
                                isSelected ? "border-primary bg-accent/40" : "border-border/80 bg-card/70",
                              )}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate font-medium text-foreground">{cand.title}</span>
                                <Badge
                                  variant={isFailed ? "destructive" : isActive ? "secondary" : "default"}
                                  className="shrink-0 text-2xs"
                                >
                                  {candidateStatusLabel(cand.status)}
                                </Badge>
                              </div>

                              {isActive ? (
                                <div className="mt-2 space-y-1.5">
                                  <div className="flex items-center justify-between text-2xs text-muted-foreground tabular-nums">
                                    <span className="flex items-center gap-1">
                                      <Loader2 className="size-3 animate-spin motion-reduce:animate-none" />
                                      {cand.stageLabel || "正在生成候选封面…"}
                                    </span>
                                    <span>{cand.progressPct}%</span>
                                  </div>
                                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                                    <div
                                      className="h-full bg-primary transition-all motion-reduce:transition-none"
                                      style={{ width: `${Math.min(100, Math.max(8, cand.progressPct))}%` }}
                                    />
                                  </div>
                                  {cand.jobId ? (
                                    <div className="flex justify-end">
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        size="sm"
                                        className="min-h-8 px-2 text-2xs"
                                        disabled={cancellingJobId === cand.jobId}
                                        onClick={() => void handleCancelJob(cand.jobId!, cand.assetId)}
                                      >
                                        <XCircle className="mr-1 size-3.5" />
                                        取消任务
                                      </Button>
                                    </div>
                                  ) : null}
                                </div>
                              ) : null}

                              {isFailed ? (
                                <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                                  <p className="min-w-0 flex-1 text-2xs text-destructive">
                                    {cand.error?.message ?? "生成未能完成，当前已生效封面不受影响。"}
                                    {cand.error?.explanation?.suggestedAction
                                      ? `（${cand.error.explanation.suggestedAction}）`
                                      : ""}
                                  </p>
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    className="min-h-8 shrink-0 text-xs"
                                    disabled={retryingAssetId === cand.assetId}
                                    onClick={() => void handleRetryCandidate(cand.assetId)}
                                  >
                                    <RefreshCw
                                      className={cn(
                                        "mr-1 size-3.5",
                                        retryingAssetId === cand.assetId && "animate-spin motion-reduce:animate-none",
                                      )}
                                    />
                                    重试生成
                                  </Button>
                                </div>
                              ) : null}

                              {isReady ? (
                                <div className="mt-2 flex items-center gap-3">
                                  <AuthorizedAssetThumb
                                    bookId={bookId}
                                    assetId={cand.assetId}
                                    alt={cand.title}
                                    className="aspect-[2/3] w-12 shrink-0"
                                  />
                                  <p className="line-clamp-2 min-w-0 flex-1 text-2xs text-muted-foreground">
                                    {cand.prompt || "候选已就绪，可选入左侧调整 2:3 裁切后应用为封面。"}
                                  </p>
                                  <Button
                                    type="button"
                                    variant={isSelected ? "secondary" : "outline"}
                                    size="sm"
                                    className="min-h-8 shrink-0 text-xs"
                                    onClick={() => selectAssetForEditing(cand.assetId)}
                                  >
                                    {isSelected ? "当前选用" : "选用裁切"}
                                  </Button>
                                </div>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}
                </TabsContent>

                {/* Tab 4: 历史版本切换与回退 */}
                <TabsContent value="history" className="space-y-3">
                  {history.length === 0 ? (
                    <div className="space-y-1.5 rounded-xl border border-dashed border-border bg-card/50 px-4 py-8 text-center text-xs text-muted-foreground">
                      <History className="mx-auto size-6 opacity-60" />
                      <p className="font-medium text-foreground">暂无历史封面版本</p>
                      <p>每次应用新书封都会自动记入历史，支持一键回退或重新载入微调。</p>
                    </div>
                  ) : (
                    <div className="max-h-96 space-y-2.5 overflow-y-auto pr-1">
                      {history.map((item, idx) => {
                        const isCurrentVersion = current?.id === item.id;
                        const isConfirmingRollback = pendingRollbackId === item.id;
                        return (
                          <div
                            key={item.id}
                            data-testid={`cover-history-item-${item.id}`}
                            className={cn(
                              "rounded-lg border p-3 text-xs",
                              isCurrentVersion ? "border-primary/60 bg-accent/30" : "border-border/80 bg-card/70",
                            )}
                          >
                            <div className="flex items-start gap-3">
                              {item.thumbnail ? (
                                <img
                                  src={item.thumbnail}
                                  alt={`历史封面版本 ${idx + 1}`}
                                  className="aspect-[2/3] w-14 shrink-0 rounded border border-border object-cover bg-muted"
                                />
                              ) : (
                                <div className="aspect-[2/3] w-14 shrink-0 rounded border border-dashed border-border bg-muted/40" />
                              )}
                              <div className="min-w-0 flex-1 space-y-1.5">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="font-medium text-foreground tabular-nums">
                                    版本 #{history.length - idx}
                                  </span>
                                  {isCurrentVersion ? (
                                    <Badge variant="default" className="text-2xs">当前生效</Badge>
                                  ) : null}
                                  <Badge variant="outline" className="text-2xs">
                                    {item.showText ? "叠字开启" : "关闭叠字"}
                                  </Badge>
                                </div>
                                <p className="text-2xs text-muted-foreground tabular-nums">
                                  {item.author ? `署名：${item.author} · ` : "无署名 · "}
                                  裁切 {item.crop.width}×{item.crop.height} ({item.crop.x}, {item.crop.y})
                                </p>

                                {!isConfirmingRollback ? (
                                  <div className="flex flex-wrap gap-2 pt-1">
                                    <Button
                                      type="button"
                                      variant="outline"
                                      size="sm"
                                      className="min-h-8 text-xs"
                                      disabled={saving}
                                      onClick={() => handleLoadHistoryToDraft(item)}
                                    >
                                      载入微调
                                    </Button>
                                    {!isCurrentVersion ? (
                                      <Button
                                        type="button"
                                        variant="outline"
                                        size="sm"
                                        className="min-h-8 text-xs"
                                        disabled={saving}
                                        onClick={() => setPendingRollbackId(item.id)}
                                      >
                                        回退到此版
                                      </Button>
                                    ) : null}
                                  </div>
                                ) : (
                                  <div
                                    role="region"
                                    aria-label="确认回退历史封面"
                                    className="mt-1.5 flex flex-wrap items-center justify-between gap-2 rounded-md bg-muted/70 p-2"
                                  >
                                    <span className="text-2xs text-foreground">
                                      确认将本书生效封面恢复为此版本？当前版本仍会保留在历史中。
                                    </span>
                                    <div className="flex gap-1.5">
                                      <Button
                                        type="button"
                                        variant="outline"
                                        size="sm"
                                        className="min-h-8 px-2.5 text-xs"
                                        disabled={saving}
                                        onClick={() => setPendingRollbackId(null)}
                                      >
                                        取消回退
                                      </Button>
                                      <Button
                                        type="button"
                                        size="sm"
                                        className="min-h-8 px-2.5 text-xs"
                                        disabled={saving}
                                        onClick={() => void handleConfirmRollback(item)}
                                      >
                                        {saving ? "回退中…" : "确认回退"}
                                      </Button>
                                    </div>
                                  </div>
                                )}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </TabsContent>
              </Tabs>
            </section>
          </div>
        </div>

        {/* 底栏：保存冲突提示、内联放弃修改确认、单一实心主动作 */}
        <DialogFooter className="flex-col gap-2.5 border-t border-border/70 bg-card/50 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between">
          {confirmingDiscard ? (
            <div
              role="alertdialog"
              aria-label="确认放弃未应用的封面修改"
              data-testid="cover-discard-confirm"
              className="flex w-full flex-wrap items-center justify-between gap-2"
            >
              <span className="text-xs text-foreground">
                当前有尚未应用的封面修改，离开后将放弃本次改动。
                {activeCandidateCount > 0 ? "（后台正在生成的候选图不会中断，重进仍可找回）" : ""}
              </span>
              <div className="flex gap-2">
                <Button
                  ref={continueEditBtnRef}
                  type="button"
                  variant="outline"
                  className="min-h-9"
                  onClick={() => setConfirmingDiscard(false)}
                >
                  继续编辑
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  className="min-h-9"
                  onClick={onClose}
                >
                  放弃修改并关闭
                </Button>
              </div>
            </div>
          ) : (
            <>
              <div className="min-w-0 flex-1 text-xs">
                {saveError ? (
                  <div className="flex flex-wrap items-center gap-2 text-destructive" data-testid="cover-save-error">
                    <AlertTriangle className="size-4 shrink-0" />
                    <span className="break-words">{saveError}</span>
                    {versionConflict ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-8 text-xs"
                        onClick={() => void loadAll()}
                      >
                        重新读取最新封面
                      </Button>
                    ) : null}
                  </div>
                ) : appliedNotice ? (
                  <div className="flex items-center gap-1.5 text-foreground" data-testid="cover-applied-notice">
                    <CheckCircle2 className="size-4 shrink-0 text-primary" />
                    <span>{appliedNotice}</span>
                  </div>
                ) : (
                  <span className="text-muted-foreground">
                    {isDirty
                      ? "已修改草稿，点击「应用为封面」后正式生效。"
                      : current
                        ? "当前展示的是本书已生效封面。"
                        : "选择或上传一张图片并调整 2:3 裁切后即可应用为封面。"}
                  </span>
                )}
              </div>

              <div className="flex shrink-0 items-center justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-9"
                  disabled={saving || uploading || submittingGenerate}
                  onClick={requestClose}
                >
                  关闭
                </Button>
                {!pendingConfirm ? (
                  <Button
                    type="button"
                    className="min-h-9"
                    disabled={!canApplyDraft}
                    onClick={() => void handleApplyDraft()}
                  >
                    {saving ? (
                      <>
                        <Loader2 className="mr-1.5 size-4 animate-spin motion-reduce:animate-none" />
                        应用中…
                      </>
                    ) : (
                      "应用为封面"
                    )}
                  </Button>
                ) : null}
              </div>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
