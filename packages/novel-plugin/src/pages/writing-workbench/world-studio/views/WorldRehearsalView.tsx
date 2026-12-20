import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, Eye, FolderOpen, Footprints, RotateCcw, Save, Undo2 } from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { ApiRequestError, fetchJson, useAuthorizedMediaUrl } from "@/hooks/use-api";
import type {
  RehearsalChoice, RehearsalRequest, RehearsalScene, RehearsalStart,
} from "../../../../engine/world-map/rehearsal-contract";
import { rehearsalSceneImageUrl } from "../../../../engine/world-map/rehearsal-contract";
import { RehearsalStage } from "./RehearsalStage";

export interface WorldRehearsalViewProps extends Omit<RehearsalStart, "branch"> {
  readonly bookId: string;
  readonly onExit: () => void;
}

type Branch = RehearsalStart["branch"];
type Command = Exclude<RehearsalRequest["action"], "open" | "choose"> | RehearsalChoice;
interface ViewState {
  branch: Branch;
  scene?: RehearsalScene;
  pending?: RehearsalRequest["action"];
  error?: string;
  feedback?: string;
}

const feedback = { open: "", choose: "", save: "已存档", load: "已读档", undo: "已回到选择前", restart: "已重新开始" };

/** 只接收本次请求的起点与角色。当前位置由服务端回放，不能拿它替换起点。 */
function matchesRequest(scene: RehearsalScene, request: RehearsalRequest): boolean {
  if (!scene || scene.povCharacter !== request.povCharacter || scene.asOfChapter !== request.asOfChapter
    || scene.locationId !== request.locationId || scene.branch !== request.branch
    || typeof scene.baseRevision !== "string" || !Number.isSafeInteger(scene.version)
    || (scene.notice !== undefined && typeof scene.notice !== "string")) return false;
  if (scene.stale === true) return true;
  return scene.stale === false && Number.isSafeInteger(scene.step) && scene.step >= 0
    && typeof scene.characterName === "string" && typeof scene.location?.name === "string"
    && (scene.illustration === undefined || (typeof scene.illustration === "string" && /^[a-f0-9]{64}$/.test(scene.illustration)))
    && typeof scene.environment === "string" && typeof scene.dialogue === "string"
    && typeof scene.canUndo === "boolean" && typeof scene.canLoad === "boolean"
    && Array.isArray(scene.cast) && scene.cast.every((name) => typeof name === "string")
    && (scene.outcome === null || typeof scene.outcome?.text === "string")
    && Array.isArray(scene.choices) && scene.choices.every((choice) => typeof choice?.id === "string"
      && typeof choice.label === "string" && typeof choice.hint === "string"
      && (choice.kind === "move" || choice.kind === "observe"));
}

function SceneIllustration({ url }: { url: string }) {
  const src = useAuthorizedMediaUrl(url);
  return src ? <img src={src} alt="试演场景插图" className="max-h-64 w-full rounded-lg object-contain" /> : null;
}
export default function WorldRehearsalView(props: WorldRehearsalViewProps) {
  const { bookId, locationId, asOfChapter, povCharacter } = props;
  // 作用域变化时连画布一起同步卸载，不等下一次 effect 才清掉上一位角色的内容。
  return <RehearsalSession key={JSON.stringify([bookId, locationId, asOfChapter, povCharacter])} {...props} />;
}

function RehearsalSession({ bookId, locationId, asOfChapter, povCharacter, onExit }: WorldRehearsalViewProps) {
  const [view, setView] = useState<ViewState>({ branch: "a", pending: "open" });
  const current = useRef<AbortController | null>(null);
  const result = useRef<HTMLDivElement>(null);
  const { scene, branch, pending, error } = view;
  const writing = Boolean(pending && pending !== "open");

  useEffect(() => {
    // 提交后按钮可能消失，键盘焦点落回正文时，从本次结果继续，而不是退回整页开头。
    if (!pending && (scene?.step || view.feedback) && document.activeElement === document.body) result.current?.focus();
  }, [pending, scene, view.feedback]);

  const send = useCallback(async (request: RehearsalRequest) => {
    if (current.current && request.action !== "open") return;
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    const { branch, action } = request;
    setView((previous) => ({ branch, pending: action, scene: action === "open" ? undefined : previous.scene }));
    try {
      const response = await fetchJson<{ ok: true; scene: RehearsalScene }>(
        `/api/books/${encodeURIComponent(bookId)}/world-map/rehearsal`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request), signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      if (response?.ok !== true || !matchesRequest(response.scene, request)) throw new Error();
      setView({ branch, scene: response.scene, feedback: feedback[action] });
    } catch (cause) {
      if (controller.signal.aborted) return;
      // 不显示解析异常、代理错误或请求参数；仅使用受限接口已清洗的业务说明。
      const safe = cause instanceof ApiRequestError && [
        "WORLD_MAP_INVALID_INPUT", "WORLD_MAP_REVISION_CONFLICT", "REHEARSAL_UNAVAILABLE",
      ].includes(cause.code ?? "");
      const message = safe ? cause.message : "无法确认当前分支的进度。请重新加载，或返回地图重新选择角色和地点。";
      setView({ branch, error: message });
    } finally {
      if (current.current === controller) current.current = null;
    }
  }, [bookId]);

  const open = useCallback((branch: Branch) => {
    void send({ action: "open", branch, povCharacter: povCharacter.trim(), asOfChapter, locationId });
  }, [send, povCharacter, asOfChapter, locationId]);

  useEffect(() => {
    open("a");
    return () => current.current?.abort();
  }, [open]);

  function act(command: Command) {
    if (!scene || pending || (scene.stale && command !== "restart")) return;
    if (command === "restart" && scene.canRestart === false) return;
    const { baseRevision, version } = scene;
    const start = { branch, povCharacter: povCharacter.trim(), asOfChapter, locationId, baseRevision, version };
    void send(typeof command === "string" ? { ...start, action: command }
      : { ...start, action: "choose", choiceId: command.id });
  }

  return (
    <section aria-label="角色试演" data-slot="world-rehearsal" className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-auto bg-background text-foreground tabular-nums [overflow-wrap:anywhere]">
      <header className="flex flex-wrap items-center gap-x-4 gap-y-2 bg-card p-3">
        <Button type="button" variant="ghost" onClick={() => { current.current?.abort(); onExit(); }}>
          <ArrowLeft aria-hidden="true" data-icon="inline-start" />返回地图
        </Button>
        <span className="flex-1 whitespace-nowrap text-sm">第 {asOfChapter} 章末试演</span>
        <ToggleGroup aria-label="试演分支" variant="outline" spacing={0} value={[branch]} disabled={writing}
          onValueChange={([next]) => { if (next === "a" || next === "b") open(next); }}>
          <ToggleGroupItem value="a">分支一</ToggleGroupItem>
          <ToggleGroupItem value="b">分支二</ToggleGroupItem>
        </ToggleGroup>
      </header>
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-4 p-4" aria-busy={Boolean(pending)}>
        {error ? (
          <Alert>
            <AlertTitle>试演暂时中断</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
            <Button className="mt-3" type="button" variant="outline" onClick={() => open(branch)}>重新加载</Button>
          </Alert>
        ) : !scene ? (
          <div role="status" className="flex flex-col gap-3 text-sm text-muted-foreground">
            正在进入试演…<Skeleton className="h-36 w-full motion-reduce:animate-none" />
          </div>
        ) : scene.stale ? (
          <Alert>
            <AlertTitle>原著已变化，试演已暂停</AlertTitle>
            <AlertDescription>{scene.notice}</AlertDescription>
            <BranchControls key={scene.version} scene={scene} disabled={writing} act={act} />
          </Alert>
        ) : (
          <>
            <RehearsalStage location={scene.location.name} character={scene.characterName} />
            {scene.illustration && <SceneIllustration key={scene.illustration} url={rehearsalSceneImageUrl(bookId, scene)} />}
            <div className="flex flex-wrap items-start gap-6">
              <div className="flex min-w-0 flex-[2_1_21rem] flex-col gap-3">
                <div ref={result} tabIndex={-1} aria-live="polite" aria-atomic="true"
                  className="scroll-m-4 rounded-md text-sm text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/50">
                  {scene.step ? `第 ${scene.step} 步` : "试演起点"}　{writing ? "正在更新…" : view.feedback}
                  {scene.step > 0 && scene.outcome && (
                    <p className="mt-2 border-l-2 border-primary pl-3 text-base leading-loose text-foreground">{scene.outcome.text}</p>
                  )}
                </div>
                {scene.notice && <p role="status" className="text-sm text-muted-foreground">{scene.notice}</p>}
                <p className="max-w-[42em] whitespace-pre-wrap font-serif text-base leading-loose">{scene.environment}</p>
                {scene.dialogue && <blockquote className="max-w-[42em] whitespace-pre-wrap font-serif text-lg leading-loose">{scene.dialogue}</blockquote>}
                {scene.cast.some((name) => name !== scene.characterName) && (
                  <p className="text-sm text-muted-foreground">试演人物：{scene.cast.join("、")}</p>
                )}
              </div>
              <div className="flex min-w-0 flex-[1_1_17rem] flex-col gap-2" role="group" aria-label="选择行动">
                <h3 className="font-medium">让{scene.characterName}怎么做？</h3>
                {scene.choices.map((choice) => (
                  <Button key={choice.id} type="button" variant="outline" disabled={writing}
                    className="h-auto min-h-11 justify-start gap-3 whitespace-normal px-3 py-2 text-left"
                    onClick={() => act(choice)}>
                    {choice.kind === "move" ? <Footprints aria-hidden="true" /> : <Eye aria-hidden="true" />}
                    <span className="min-w-0">{choice.label}
                      {choice.hint && <span className="block text-xs font-normal text-muted-foreground">{choice.hint}</span>}
                    </span>
                  </Button>
                ))}
                {!scene.choices.length && <p className="text-sm text-muted-foreground">当前没有可选行动。可切换分支或返回地图。</p>}
                <BranchControls key={scene.version} scene={scene} disabled={writing} act={act} />
              </div>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">假定角色从所选地点出发，不代表原著中的行踪。选择与存档仅保存在当前分支，不改写原著。</p>
          </>
        )}
      </div>
    </section>
  );
}

function BranchControls({ scene, disabled, act }: {
  scene: RehearsalScene;
  disabled: boolean;
  act: (command: Command) => void;
}) {
  const [confirm, setConfirm] = useState<"restart" | "save" | "load" | null>(null);
  if (confirm) {
    return (
      <div role="group" aria-label="确认分支操作" className="mt-3 flex flex-wrap items-center gap-2 text-sm">
        <p className="w-full">{confirm === "restart" ? "重新开始会清空本分支的选择与存档。"
          : confirm === "save" ? "将覆盖本分支原有的存档。" : "读档将用存档替换本分支当前进度。"}</p>
        <Button type="button" disabled={disabled} onClick={() => { setConfirm(null); act(confirm); }}>
          {confirm === "restart" ? "清空并重新开始" : confirm === "save" ? "覆盖存档" : "恢复存档"}
        </Button>
        <Button type="button" variant="ghost" onClick={() => setConfirm(null)}>取消</Button>
      </div>
    );
  }
  const restart = scene.canRestart !== false && (
    <Button type="button" variant="outline" disabled={disabled} onClick={() => setConfirm("restart")}>
      <RotateCcw aria-hidden="true" />{scene.stale ? "按新稿重新开始" : "重新开始"}
    </Button>
  );
  if (scene.stale) return restart ? <div className="mt-3">{restart}</div> : null;
  return (
    <div className="mt-2 flex flex-wrap gap-1" role="group" aria-label="分支进度">
      <Button type="button" variant="ghost" disabled={disabled || !scene.canUndo} onClick={() => act("undo")}>
        <Undo2 aria-hidden="true" />回到选择前
      </Button>
      <Button type="button" variant="ghost" disabled={disabled} onClick={() => scene.canLoad ? setConfirm("save") : act("save")}>
        <Save aria-hidden="true" />存档
      </Button>
      <Button type="button" variant="ghost" disabled={disabled || !scene.canLoad} onClick={() => scene.canUndo ? setConfirm("load") : act("load")}>
        <FolderOpen aria-hidden="true" />读档
      </Button>
      {!scene.choices.length && restart}
    </div>
  );
}
