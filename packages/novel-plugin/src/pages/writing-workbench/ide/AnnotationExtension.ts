/**
 * AnnotationExtension —— 章节便签旁批的正文锚点装饰。
 *
 * 与审稿意见波浪线同一套思路：正文每次变化都按引文重新匹配，
 * 不维护绝对偏移，所以作者删改正文不会把旁批甩到错误段落。
 * 命中处加一根极细的高亮细线（页边轨的视觉线头），尾部挂一枚圆形徽标——
 * 窄屏时页边轨收起，这枚行间徽标就是旁批的入口。
 */

import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";

import type { ChapterAnnotation } from "../chapter-annotations";

export interface EditorAnnotationAnchor {
  readonly id: string;
  readonly annotation: ChapterAnnotation;
  readonly from: number;
  readonly to: number;
}

export const annotationPluginKey = new PluginKey<DecorationSet>("chapter-annotation");
export const ANNOTATION_REFRESH = "chapter-annotation-refresh";

/**
 * 在文档里按引文定位一条旁批。
 * 引文在创建时压缩过空白（normalizeQuote），跨段落引文无法逐字命中；
 * 先尝试单文本节点内整段命中（最常见），失败退回「首词定头、尾词定尾」的近似锚。
 */
export function locateAnnotationInDoc(
  doc: ProseMirrorNode,
  annotation: ChapterAnnotation,
): { from: number; to: number } | null {
  if (!annotation.quote) return null;
  let direct: { from: number; to: number } | null = null;
  doc.descendants((node, pos) => {
    if (direct || !node.isText || !node.text) return false;
    const at = node.text.indexOf(annotation.quote);
    if (at !== -1) {
      direct = { from: pos + at, to: pos + at + annotation.quote.length };
    }
    return true;
  });
  if (direct) return direct;

  // 近似锚：引文首段（前 12 字）定起点、末段（后 12 字）定终点。
  const head = annotation.quote.slice(0, 12);
  const tail = annotation.quote.slice(-12);
  let headPos: number | null = null;
  let tailPos: number | null = null;
  doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return true;
    if (headPos === null) {
      const at = node.text.indexOf(head);
      if (at !== -1) headPos = pos + at;
    }
    if (tailPos === null) {
      const at = node.text.indexOf(tail);
      if (at !== -1) tailPos = pos + at + tail.length;
    }
    return true;
  });
  if (headPos === null || tailPos === null || (tailPos as number) <= (headPos as number)) return null;
  return { from: headPos, to: tailPos };
}

export function matchAnnotationsInDoc(
  doc: ProseMirrorNode,
  annotations: readonly ChapterAnnotation[],
): EditorAnnotationAnchor[] {
  const anchors: EditorAnnotationAnchor[] = [];
  for (const annotation of annotations) {
    const located = locateAnnotationInDoc(doc, annotation);
    if (!located) continue;
    anchors.push({ id: annotation.id, annotation, from: located.from, to: located.to });
  }
  return anchors.sort((a, b) => a.from - b.from);
}

function buildAnnotationDecorations(
  doc: ProseMirrorNode,
  annotations: readonly ChapterAnnotation[],
): DecorationSet {
  const anchors = matchAnnotationsInDoc(doc, annotations);
  if (anchors.length === 0) return DecorationSet.empty;
  const decorations = anchors.flatMap((anchor) => [
    Decoration.inline(anchor.from, anchor.to, {
      class: "nf-annotation-line",
      "data-annotation-id": anchor.id,
    }),
    Decoration.widget(anchor.to, () => {
      const badge = document.createElement("button");
      badge.type = "button";
      badge.className = `nf-annotation-badge${anchor.annotation.kind === "instruction" ? " nf-annotation-badge--instruction" : ""}`;
      badge.dataset.annotationId = anchor.id;
      badge.title = `${anchor.annotation.kind === "instruction" ? "给 AI 的就地指令" : "灵感随记"}：${anchor.annotation.text}`;
      badge.setAttribute("aria-label", `旁批：${anchor.annotation.text}`);
      badge.textContent = anchor.annotation.kind === "instruction" ? "AI" : "✎";
      return badge;
    }, { side: 1, key: `ann-badge-${anchor.id}` }),
  ]);
  return DecorationSet.create(doc, decorations);
}

export interface AnnotationExtensionOptions {
  readonly getAnnotations: () => readonly ChapterAnnotation[];
}

export const AnnotationExtension = Extension.create<AnnotationExtensionOptions>({
  name: "chapterAnnotation",

  addOptions() {
    return {
      getAnnotations: () => [],
    };
  },

  addProseMirrorPlugins() {
    const options = this.options;
    return [
      new Plugin<DecorationSet>({
        key: annotationPluginKey,
        state: {
          init: (_config, state) => buildAnnotationDecorations(state.doc, options.getAnnotations()),
          apply: (tr, previous, _oldState, newState) => {
            if (tr.docChanged || tr.getMeta(ANNOTATION_REFRESH)) {
              return buildAnnotationDecorations(newState.doc, options.getAnnotations());
            }
            return previous;
          },
        },
        props: {
          decorations(state) {
            return annotationPluginKey.getState(state) ?? DecorationSet.empty;
          },
        },
      }),
    ];
  },
});
