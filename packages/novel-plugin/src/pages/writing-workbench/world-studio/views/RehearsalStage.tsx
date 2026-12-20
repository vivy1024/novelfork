import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Scene } from "phaser";

import { useMapMotion } from "../map-motion";
import { mountStillPhaser } from "./phaser-still";

interface StageProps {
  readonly location: string;
  readonly character: string;
}

/** 地名决定纸纹，角色名落印。没有获准的实景素材时，不臆画环境、路线或人物外貌。 */
function paint(scene: Scene, host: HTMLElement, width: number, height: number, dpr: number, model: StageProps) {
  const tokens = getComputedStyle(host);
  const read = (name: string) => tokens.getPropertyValue(name).trim();
  const ink = Number.parseInt(read("--primary").slice(1), 16);
  const paper = read("--primary-foreground");
  if (!Number.isFinite(ink) || !paper) throw new Error("未取得画布主题");

  // DisplayList.removeAll 的参数是“跳过回调”，不会销毁文字纹理。
  for (const child of [...scene.children.list]) child.destroy();
  const pen = scene.add.graphics();
  const x = width * 0.78;
  const y = height * 0.5;
  const r = Math.min(width * 0.15, height * 0.38);
  const phase = Array.from(model.location).reduce((sum, letter) => sum + letter.codePointAt(0)!, 0);
  for (let line = 0; line < 12; line++) {
    pen.lineStyle(dpr, ink, 0.05 + line * 0.009).beginPath();
    for (let i = 0; i <= 60; i++) {
      const t = i / 60;
      const offset = 0.06 * Math.sin(t * 10 + line / 6 + phase) + 0.09 * Math.sin(t * 5 + phase);
      const v = height * (0.7 + 0.03 * line + offset);
      if (!i) pen.moveTo(0, v);
      else pen.lineTo(t * width, v);
    }
    pen.strokePath();
  }
  pen.fillStyle(ink, 0.09).fillCircle(x, y, r);
  pen.lineStyle(dpr, ink, 0.38).strokeCircle(x, y, r + 4 * dpr);
  pen.fillStyle(ink, 0.9).fillCircle(x, y - r * 0.34, r * 0.26);
  pen.fillEllipse(x, y + r * 0.4, r * 1.28, r * 0.9);
  scene.add.text(x, y + r * 0.4, Array.from(model.character)[0] ?? "", {
    fontFamily: read("--font-display"), fontSize: `${Math.round(r * 0.5)}px`, color: paper,
  }).setOrigin(0.5);
}

export function RehearsalStage({ location, character }: StageProps) {
  const host = useRef<HTMLDivElement>(null);
  const model = useRef({ location, character });
  const redraw = useRef<(() => void) | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const motion = useMapMotion();

  useLayoutEffect(() => {
    model.current = { location, character };
    redraw.current?.();
  }, [location, character]);

  useEffect(() => {
    const node = host.current;
    if (!node) return;
    let repaint: (() => void) | undefined;
    const stage = mountStillPhaser(node, {
      create: (scene) => { scene.cameras.main.setRoundPixels(true); },
      resize: (scene, width, height, dpr) => {
        repaint = () => paint(scene, node, width, height, dpr, model.current);
        repaint();
      },
      onReady: () => setStatus("ready"),
      onError: () => setStatus("failed"),
    });
    const refresh = () => {
      if (!repaint) return;
      try {
        repaint();
        stage.render();
      } catch {
        stage.destroy();
        setStatus("failed");
      }
    };
    redraw.current = refresh;
    const observer = new MutationObserver(refresh);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-nf-style"] });
    return () => {
      observer.disconnect();
      redraw.current = null;
      stage.destroy();
    };
  }, []);

  return (
    <div data-slot="rehearsal-stage" className="relative flex min-h-36 flex-col justify-center gap-2 overflow-hidden rounded-lg bg-secondary py-5 pl-5 pr-[42%]">
      <div aria-hidden="true" ref={host} className="pointer-events-none absolute inset-0 transition-opacity motion-reduce:transition-none"
        style={{ opacity: status === "ready" ? 1 : 0, transitionDuration: `${motion.stackSwitchMs}ms`, transitionTimingFunction: motion.easeOut }} />
      <h2 className="relative font-serif text-2xl text-secondary-foreground">{location}</h2>
      <p className="relative text-sm text-primary">{character}视角</p>
      {status === "failed" && <p className="text-xs text-muted-foreground">画布不可用，已切换到文字试演。</p>}
    </div>
  );
}
