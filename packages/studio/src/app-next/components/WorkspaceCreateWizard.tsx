import { useState, type FormEvent } from "react";
import { FolderOpen, FolderPlus, HardDrive } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { DirectoryPickerDialog } from "./DirectoryPickerDialog";

export type WorkspaceSource = "none" | "new" | "existing";
export type WorkspaceCreateInput = {
  title: string;
  projectInit: {
    source: WorkspaceSource;
    workspaceRoot?: string;
    managedByNovelFork: boolean;
  };
};

const SOURCE_OPTIONS: ReadonlyArray<{
  readonly value: WorkspaceSource;
  readonly label: string;
  readonly description: string;
  readonly icon: typeof HardDrive;
}> = [
  {
    value: "none",
    label: "默认位置",
    description: "存放在 NovelFork 数据目录中，开箱即写",
    icon: HardDrive,
  },
  {
    value: "new",
    label: "新文件夹",
    description: "在指定目录中新建独立的作品文件夹",
    icon: FolderPlus,
  },
  {
    value: "existing",
    label: "已有文件夹",
    description: "绑定你电脑里已有的文件夹，不移动原文件",
    icon: FolderOpen,
  },
];

export function WorkspaceCreateWizard({
  open,
  onOpenChange,
  onSubmit,
  submitting = false,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSubmit: (input: WorkspaceCreateInput) => Promise<void>;
  readonly submitting?: boolean;
}) {
  const [title, setTitle] = useState("");
  const [source, setSource] = useState<WorkspaceSource>("none");
  const [workspaceRoot, setWorkspaceRoot] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if ((source === "existing" || source === "new") && !workspaceRoot.trim()) {
      setError(source === "new" ? "请选择新建 workspace 目录" : "请选择已有 workspace 目录");
      return;
    }
    setError(null);
    const root = workspaceRoot.trim();
    // 用户选定的绝对路径即为 book_root；外部目录不可被默认当成受控托管目录。
    await onSubmit({
      title: title.trim() || "未命名作品",
      projectInit: {
        source,
        managedByNovelFork: source === "none" ? true : false,
        ...(root ? { workspaceRoot: root } : {}),
      },
    });
  };

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle className="nf-display text-xl">新建作品</DialogTitle>
            <DialogDescription>
              取个书名即可直接进入稿纸；存放位置可随时按需指定，选已有文件夹不会移动里面的文件。
            </DialogDescription>
          </DialogHeader>

          <form className="space-y-5" onSubmit={(event) => void submit(event)}>
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="workspace-create-title">作品名称</FieldLabel>
                <Input
                  id="workspace-create-title"
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  placeholder="留空则使用未命名作品"
                  autoFocus
                />
              </Field>

              <Field>
                <FieldLabel>存放位置</FieldLabel>
                <div className="grid gap-2 sm:grid-cols-3" role="group" aria-label="存放位置">
                  {SOURCE_OPTIONS.map((option) => {
                    const Icon = option.icon;
                    const active = source === option.value;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        aria-pressed={active}
                        className={cn(
                          "flex min-h-10 flex-col items-start gap-1 rounded-lg border px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          active
                            ? "border-primary bg-primary/10 text-foreground"
                            : "border-border bg-muted/40 text-muted-foreground hover:bg-muted/70 hover:text-foreground",
                        )}
                        onClick={() => {
                          setSource(option.value);
                          setError(null);
                        }}
                      >
                        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
                          <Icon className="size-3.5 text-primary" aria-hidden="true" />
                          {option.label}
                        </span>
                        <span className="text-2xs leading-snug text-muted-foreground">
                          {option.description}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {source !== "none" ? (
                  <div className="mt-2.5 flex gap-2">
                    <Input
                      value={workspaceRoot}
                      readOnly={source === "existing"}
                      onChange={(event) => setWorkspaceRoot(event.target.value)}
                      placeholder="选择存放作品的文件夹"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-9 shrink-0"
                      onClick={() => setPickerOpen(true)}
                    >
                      选择目录
                    </Button>
                  </div>
                ) : (
                  <FieldDescription>作品保存在 NovelFork 的数据目录里。</FieldDescription>
                )}
              </Field>
            </FieldGroup>

            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                className="min-h-9"
                onClick={() => onOpenChange(false)}
              >
                取消
              </Button>
              <Button type="submit" className="min-h-9" disabled={submitting}>
                {submitting ? "创建中…" : "开始创作"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <DirectoryPickerDialog
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        onSelect={(path) => {
          setWorkspaceRoot(path);
          setError(null);
          setPickerOpen(false);
        }}
        initialPath={workspaceRoot || undefined}
      />
    </>
  );
}
