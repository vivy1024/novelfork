import { BookOpen, ImagePlus } from "lucide-react";

import type { EmbeddedSettingsExtension } from "@vivy1024/narrafork-runtime-bridge/frontend/runtime-page";

import { createRuntimeAdminRequest } from "../runtime-admin/client";
import { AboutPanel } from "./panels/AboutPanel";
import { AppearancePanel } from "./panels/AppearancePanel";
import { EmbeddingSettingsPanel } from "./panels/EmbeddingSettingsPanel";
import { MediaProvidersSettingsPanel } from "./panels/MediaProvidersSettingsPanel";

/**
 * 产品设置并入 Runtime 设置页（见 fork 的 settings-host-extension）：
 * - 侧栏「小说」分组：只放跨书的小说专属设置（向量模型、多模态生图/视频）；
 * - 外观与界面：书房主题放在 Runtime 原外观页顶部，并隐藏它的插件主题下拉框，配色只认书房主题；
 * - 关于：整页换成 NovelFork 的版本与项目信息（Runtime 构建号仍在其中）；
 * Runtime 已有的（OLED、用户）由 Runtime 原页自己负责，不在这里重复。
 */
export const NOVELFORK_SETTINGS_EXTENSION: EmbeddedSettingsExtension = {
  manualSetupWizard: true,
  initialModelNotice: (model) => model
    ? `已将 ${model} 设为默认模型和摘要模型。可在「设置 → 模型」中更改。`
    : "服务商已添加，但未能自动设置对话模型。请在「设置 → 模型」中手动选择。",
  projectDirRecommendation: {
    label: "推荐使用书库目录",
    description: "你的书会存在这里。也可以为其他会话另选起始目录，书库位置不会改变。",
    async load() {
      const { path } = await createRuntimeAdminRequest()<{ path: string }>(
        "/api/novelfork/prepare-library", { method: "POST" },
      );
      return path;
    },
  },
  groups: [
    {
      id: "novel",
      label: "小说",
      pages: [
        {
          id: "embedding",
          label: "向量模型",
          Icon: BookOpen,
          Component: EmbeddingSettingsPanel,
        },
        {
          id: "media-providers",
          label: "多模态生图/视频",
          Icon: ImagePlus,
          Component: MediaProvidersSettingsPanel,
        },
      ],
    },
  ],
  AppearanceSection: AppearancePanel,
  hidePluginThemes: true,
  About: AboutPanel,
};
