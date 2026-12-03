/**
 * 星图（3D）视图：立体星域、天体、示意轨道、航线（巡航实线 / 跃迁虚线）、距离环与测距。
 *
 * - 先探测 WebGL；不可用、运行中 `webglcontextlost` 或 R3F 渲染异常时无缝换成 `FallbackSpaceView`；
 * - 星空背景是确定性分布的静态点云（不旋转），相机转动时自然产生视差；
 * - ≤ 2000 个天体用小球体；> 2000 自动切 `InstancedMesh`，且只给重点天体渲染 `<Html>` 中文标签；
 * - 航线只在选中 / 高亮时沿 dashOffset 流动，减少动效时静止；
 * - 双击关联子图的天体：800ms 镜头飞行（可跳过；减少动效时 160ms 淡入）后钻入；
 * - 亮度迷雾（§6.3）：与降级视图共用 `resolveSpaceBodyAppearance`，主角视角 rumored 半亮 + 虚线环，作者视角 hidden 暗灰点；
 * - 进行中航程：高亮已航行段 + 飞船当前位置（跃迁中段淡出、临近终点淡入；减少动效时直接落终点）；
 * - 组件卸载时显式释放自建几何体与材质。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { Canvas, useFrame, useThree, type ThreeEvent } from "@react-three/fiber";
import { CameraControls, Line } from "@react-three/drei";
import { Crosshair, MapPin, Ruler, RotateCcw } from "lucide-react";

import type { Planet3DViewProps } from "./Planet3DView";
import { planCameraFlight, useCameraFlight, easeInOutCubic, type SpaceScale } from "./camera-flight";
import {
  buildSpaceSceneData,
  describeBodyDistance,
  FallbackSpaceView,
  hasTrayDrag,
  readTrayDragLocationId,
  resolveSpaceBodyAppearance,
  SpaceFlightOverlay,
  SpaceToolButton,
  type SpaceBody,
  type SpaceSceneData,
} from "./FallbackSpaceView";
import { generateStarfield, sampleEllipse, sceneToSpace, spaceToScene, type Vec3 } from "./space-math";
import { detectWebGLSupport, watchWebGLContextLoss, WebGLErrorBoundary } from "./webgl-support";

export type StarMap3DViewProps = Planet3DViewProps;

/** 场景水平面（y 恒定）上的小圆，用于传闻天体的虚线环。 */
function circlePoints(center: Vec3, radius: number, segments = 32): Vec3[] {
  const pts: Vec3[] = [];
  for (let i = 0; i <= segments; i += 1) {
    const a = (i / segments) * Math.PI * 2;
    pts.push([center[0] + Math.cos(a) * radius, center[1], center[2] + Math.sin(a) * radius]);
  }
  return pts;
}

const SCENE_COLORS = {
  background: "#070b16",
  star: "#ffd27a",
  starGlow: "#ffb347",
  body: "#9cc4ff",
  bodyCapital: "#e8b04a",
  bodySelected: "#ffffff",
  vehicle: "#8be0c8",
  orbit: "#5a6f99",
  route: "#7f93bd",
  routeActive: "#ffd27a",
  ring: "#8aa0c8",
  measure: "#ff9f7a",
  muted: "#6b7385",
  traveled: "#ffb347",
  vesselActive: "#ffe2a8",
} as const;

/** 星图在场景里统一缩放到半径约 10 个场景单位，避免 ly 量级坐标撑爆相机远平面。 */
const SCENE_RADIUS = 10;
const INSTANCING_THRESHOLD = 2000;
const MAX_INSTANCED_LABELS = 200;
const PERSPECTIVE_POLAR = (60 * Math.PI) / 180; // 30° 俯角
const TOP_DOWN_POLAR = 0.0001;

function childScale(kind: SpaceBody["childMapKind"]): SpaceScale {
  if (kind === "star-map-3d") return "star-map-3d";
  if (kind === "planet-3d") return "planet-3d";
  return "2d";
}

export function StarMap3DView(props: StarMap3DViewProps) {
  const { currentMap, motion, onDrillIntoMap, onSkipFlight, bottomRightSlot } = props;
  const support = useMemo(() => detectWebGLSupport(), []);
  const [failure, setFailure] = useState<string | null>(null);
  const [preset, setPreset] = useState<"perspective" | "top">("perspective");
  const [measureMode, setMeasureMode] = useState(false);
  const [measureIds, setMeasureIds] = useState<string[]>([]);
  const [placeMode, setPlaceMode] = useState(false);
  const controlsRef = useRef<CameraControls | null>(null);
  const pickRef = useRef<((clientX: number, clientY: number) => Vec3 | null) | null>(null);
  const flightTargetRef = useRef<{ fromPos: Vec3; fromTarget: Vec3; toPos: Vec3; toTarget: Vec3 } | null>(null);
  const axisRef = useRef<SVGSVGElement | null>(null);
  const labelOverlayRef = useRef<HTMLDivElement | null>(null);
  const unwatchRef = useRef<(() => void) | null>(null);
  const flight = useCameraFlight();

  useEffect(() => () => unwatchRef.current?.(), []);

  const scene = useMemo(
    () => buildSpaceSceneData(props.doc, currentMap, props.projection, props.perspectiveMode, { reducedMotion: motion.reduced }),
    [props.doc, currentMap, props.projection, props.perspectiveMode, motion.reduced],
  );
  const effectiveExtent = useMemo(() => {
    let maxDist = 0;
    for (const body of scene.bodies) {
      const d = Math.hypot(body.pos.x, body.pos.y, body.pos.z);
      if (d > maxDist) maxDist = d;
    }
    return maxDist > 0 ? Math.max(2, maxDist * 1.35) : Math.max(1, scene.extent);
  }, [scene.bodies, scene.extent]);
  const sceneScale = SCENE_RADIUS / Math.max(1e-6, effectiveExtent);
  const armedLocationId = props.placementLocationId
    ?? (placeMode && props.selection?.kind === "location" ? props.selection.id : null);

  const bodyById = useMemo(() => new Map(scene.bodies.map((b) => [b.id, b])), [scene.bodies]);
  const measureText = measureIds.length === 2 && bodyById.get(measureIds[0]!) && bodyById.get(measureIds[1]!)
    ? describeBodyDistance(scene, bodyById.get(measureIds[0]!)!, bodyById.get(measureIds[1]!)!)
    : null;

  useEffect(() => {
    const controls = controlsRef.current;
    if (!controls) return;
    void controls.rotatePolarTo(preset === "top" ? TOP_DOWN_POLAR : PERSPECTIVE_POLAR, !motion.reduced);
  }, [preset, motion.reduced]);

  const handleBodyClick = useCallback((body: SpaceBody) => {
    if (measureMode) {
      setMeasureIds((ids) => (ids.length >= 2 ? [body.id] : ids[0] === body.id ? ids : [...ids, body.id]));
      return;
    }
    props.onSelectionChange({ kind: "location", id: body.id });
  }, [measureMode, props]);

  const drillIntoBody = useCallback((body: SpaceBody) => {
    if (!body.childMapId || flight.active) return;
    const mapId = body.childMapId;
    const plan = planCameraFlight({ from: "star-map-3d", to: childScale(body.childMapKind), direction: "drill", reduced: motion.reduced });
    const controls = controlsRef.current;
    if (plan.cameraFlight && controls) {
      const pos = new THREE.Vector3();
      const target = new THREE.Vector3();
      controls.getPosition(pos);
      controls.getTarget(target);
      const [bx, by, bz] = spaceToScene(body.pos).map((v) => v * sceneScale) as Vec3;
      const offset = pos.clone().sub(target).normalize().multiplyScalar(0.6);
      flightTargetRef.current = {
        fromPos: [pos.x, pos.y, pos.z],
        fromTarget: [target.x, target.y, target.z],
        toPos: [bx + offset.x, by + offset.y, bz + offset.z],
        toTarget: [bx, by, bz],
      };
    } else {
      flightTargetRef.current = null;
    }
    flight.start(plan, () => {
      flightTargetRef.current = null;
      onDrillIntoMap(mapId);
    });
  }, [flight, motion.reduced, onDrillIntoMap, sceneScale]);

  const fallback = (reason?: string) => (
    <FallbackSpaceView
      mode="star-map-3d"
      doc={props.doc}
      currentMap={currentMap}
      projection={props.projection}
      perspectiveMode={props.perspectiveMode}
      selection={props.selection}
      onSelectionChange={props.onSelectionChange}
      highlightedEdgeIds={props.highlightedEdgeIds}
      onPlaceLocation={props.onPlaceLocation}
      onDrillIntoMap={onDrillIntoMap}
      placementLocationId={armedLocationId}
      reason={reason}
      bottomRightSlot={bottomRightSlot}
      reducedMotion={motion.reduced}
    />
  );

  if (!support.supported || failure) return fallback(failure ?? support.reason);

  const selectedId = props.selection?.kind === "location" ? props.selection.id : null;
  const selectedBody = selectedId ? scene.bodies.find((b) => b.id === selectedId) : undefined;
  const instanced = scene.bodies.length > INSTANCING_THRESHOLD;
  const labeledBodies = useMemo(() => {
    if (!instanced) return scene.bodies;
    return scene.bodies
      .filter((b) => b.id === selectedId || b.childMapId || b.kind === "capital" || measureIds.includes(b.id))
      .slice(0, MAX_INSTANCED_LABELS);
  }, [instanced, scene.bodies, selectedId, measureIds]);

  const fadeMs = flight.plan?.segments.find((seg) => seg.phase === "fading")?.durationMs ?? 160;
  const placeAtScenePoint = (locationId: string, point: Vec3) => {
    const pos = sceneToSpace([point[0] / sceneScale, point[1] / sceneScale, point[2] / sceneScale]);
    props.onPlaceLocation(locationId, { kind: "space", pos, unit: scene.unit });
  };

  return (
    <div
      className="relative size-full min-h-0 overflow-hidden"
      style={{ background: SCENE_COLORS.background }}
      data-testid="star-map-3d-view"
      onDragOver={(event) => {
        if (hasTrayDrag(event.dataTransfer)) {
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
        }
      }}
      onDrop={(event) => {
        const id = readTrayDragLocationId(event.dataTransfer);
        if (!id) return;
        event.preventDefault();
        const hit = pickRef.current?.(event.clientX, event.clientY);
        if (hit) placeAtScenePoint(id, hit);
      }}
    >
      <WebGLErrorBoundary fallback={(reason) => fallback(reason)} onError={setFailure}>
        <Canvas
          frameloop="demand"
          dpr={[1, 2]}
          camera={{ fov: 45, near: 0.01, far: 2000, position: [0, SCENE_RADIUS * 1.1, SCENE_RADIUS * 1.9] }}
          gl={{ antialias: true, powerPreference: "default" }}
          onCreated={({ gl }) => {
            unwatchRef.current?.();
            unwatchRef.current = watchWebGLContextLoss(gl.domElement, (reason) => setFailure(reason));
          }}
        >
          <CameraControls
            ref={controlsRef}
            makeDefault
            minDistance={0.3}
            maxDistance={SCENE_RADIUS * 8}
            smoothTime={0.18}
            draggingSmoothTime={0.08}
          />
          <StarMapScene
            scene={scene}
            sceneScale={sceneScale}
            showCentralStar={currentMap.scaleTier === "star-system"}
            selection={props.selection}
            highlightedEdgeIds={props.highlightedEdgeIds}
            reducedMotion={motion.reduced}
            measureIds={measureIds}
            armedLocationId={armedLocationId}
            onBodyClick={handleBodyClick}
            onBodyDoubleClick={drillIntoBody}
            onRouteClick={(id) => props.onSelectionChange({ kind: "edge", id })}
            onEmptyClick={(point) => {
              if (armedLocationId) placeAtScenePoint(armedLocationId, point);
              else if (!measureMode) props.onSelectionChange(null);
            }}
            pickRef={pickRef}
            controlsRef={controlsRef}
            axisRef={axisRef}
            flightTargetRef={flightTargetRef}
            flightControllerRef={flight.controllerRef}
            flightActive={flight.phase === "flying"}
            labelOverlayRef={labelOverlayRef}
          />
        </Canvas>
      </WebGLErrorBoundary>

      {/* 同级 DOM 中文标签投影层：避免 drei <Html> 在 React 19 下卸载竞态 */}
      <div ref={labelOverlayRef} className="pointer-events-none absolute inset-0 z-[5] overflow-hidden" aria-label="星图天体标签">
        {selectedBody ? [1, 5, 10].map((r) => (
          <div
            key={`ring-${r}`}
            data-star-label={`ring:${r}`}
            className="pointer-events-none absolute left-0 top-0 whitespace-nowrap text-2xs tabular-nums text-muted-foreground will-change-transform"
            style={{ opacity: 0 }}
          >
            {`${r} ${scene.unit === "ly" ? "光年" : scene.unit}`}
          </div>
        )) : null}
        {labeledBodies.map((body) => {
          const selected = body.id === selectedId;
          const look = resolveSpaceBodyAppearance(body.disclosure, scene.perspectiveMode);
          return (
            <div
              key={body.id}
              data-star-label={`body:${body.id}`}
              data-disclosure={body.disclosure}
              role="button"
              tabIndex={0}
              onClick={() => handleBodyClick(body)}
              onDoubleClick={() => drillIntoBody(body)}
              onKeyDown={(event) => {
                if (event.key === "Enter") handleBodyClick(body);
              }}
              className={`pointer-events-auto absolute left-0 top-0 cursor-pointer whitespace-nowrap rounded-md px-1.5 py-0.5 text-2xs shadow-sm will-change-transform ${
                selected ? "bg-primary text-primary-foreground" : "bg-card/85 text-foreground"
              }`}
              style={{ opacity: 0 }}
            >
              <span className={look.muted && !selected ? "text-muted-foreground" : undefined} style={{ opacity: selected ? 1 : Math.max(0.35, look.opacity) }}>
                {body.name}
                {body.disclosure === "rumored" ? "（传闻）" : null}
              </span>
              {body.childMapId ? <span className="ml-1 text-muted-foreground">›</span> : null}
            </div>
          );
        })}
      </div>

      <div className="absolute left-3 top-3 z-10 flex items-center gap-0.5 rounded-lg border border-border bg-card/92 p-0.5 shadow-sm backdrop-blur" data-testid="star-map-3d-toolbar">
        <SpaceToolButton
          label="测距：依次点两个天体"
          active={measureMode}
          onClick={() => {
            setMeasureMode((v) => !v);
            setMeasureIds([]);
          }}
        >
          <Ruler className="size-3.5" />
          <span>测距</span>
        </SpaceToolButton>
        <SpaceToolButton
          label={props.placementLocationId ? "托盘落点模式进行中：点击星域平面放置" : "落点模式：点击星域平面放置当前选中地点"}
          active={placeMode || Boolean(props.placementLocationId)}
          onClick={() => setPlaceMode((v) => !v)}
        >
          {armedLocationId ? <Crosshair className="size-3.5" /> : <MapPin className="size-3.5" />}
        </SpaceToolButton>
        <SpaceToolButton
          label="重置视角"
          onClick={() => {
            setPreset("perspective");
            void controlsRef.current?.setLookAt(0, SCENE_RADIUS * 1.1, SCENE_RADIUS * 1.9, 0, 0, 0, !motion.reduced);
          }}
        >
          <RotateCcw className="size-3.5" />
        </SpaceToolButton>
        {measureMode ? (
          <span className="px-2 text-xs tabular-nums text-foreground" data-testid="star-map-measure-result">
            {measureText ?? (measureIds.length === 1 ? "再点一个天体" : "点第一个天体")}
          </span>
        ) : null}
      </div>

      <div className="absolute right-3 top-3 z-10 flex items-center gap-2">
        <div className="flex items-center gap-0.5 rounded-lg border border-border bg-card/92 p-0.5 shadow-sm backdrop-blur">
          <SpaceToolButton label="俯视平面" active={preset === "top"} onClick={() => setPreset("top")}>俯视平面</SpaceToolButton>
          <SpaceToolButton label="30° 透视" active={preset === "perspective"} onClick={() => setPreset("perspective")}>30° 透视</SpaceToolButton>
        </div>
        <svg ref={axisRef} width={48} height={48} viewBox="-24 -24 48 48" className="rounded-lg border border-border bg-card/80" aria-label="坐标轴指示">
          <line data-axis="x" x1={0} y1={0} x2={16} y2={0} stroke="var(--destructive)" strokeWidth={1.5} />
          <line data-axis="y" x1={0} y1={0} x2={0} y2={-16} stroke="var(--success)" strokeWidth={1.5} />
          <line data-axis="z" x1={0} y1={0} x2={0} y2={-16} stroke="var(--info)" strokeWidth={1.5} />
          <text data-axis-label="x" x={18} y={3} fontSize={7} fill="var(--foreground)">x</text>
          <text data-axis-label="y" x={0} y={-18} fontSize={7} fill="var(--foreground)">y</text>
          <text data-axis-label="z" x={0} y={-18} fontSize={7} fill="var(--foreground)">z</text>
        </svg>
      </div>

      <SpaceFlightOverlay
        phase={flight.phase}
        fadeMs={fadeMs}
        onSkip={() => {
          flight.skip();
          onSkipFlight?.();
        }}
      />

      {bottomRightSlot ? (
        <div className="pointer-events-none absolute bottom-3 right-3 z-10 flex flex-col items-end gap-2">{bottomRightSlot}</div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 场景
// ---------------------------------------------------------------------------

interface StarMapSceneProps {
  readonly scene: SpaceSceneData;
  readonly sceneScale: number;
  readonly showCentralStar: boolean;
  readonly selection: Planet3DViewProps["selection"];
  readonly highlightedEdgeIds?: ReadonlySet<string>;
  readonly reducedMotion: boolean;
  readonly measureIds: readonly string[];
  readonly armedLocationId: string | null;
  readonly onBodyClick: (body: SpaceBody) => void;
  readonly onBodyDoubleClick: (body: SpaceBody) => void;
  readonly onRouteClick: (routeId: string) => void;
  readonly onEmptyClick: (point: Vec3) => void;
  readonly pickRef: React.MutableRefObject<((clientX: number, clientY: number) => Vec3 | null) | null>;
  readonly controlsRef: React.MutableRefObject<CameraControls | null>;
  readonly axisRef: React.MutableRefObject<SVGSVGElement | null>;
  readonly flightTargetRef: React.MutableRefObject<{ fromPos: Vec3; fromTarget: Vec3; toPos: Vec3; toTarget: Vec3 } | null>;
  readonly flightControllerRef: ReturnType<typeof useCameraFlight>["controllerRef"];
  readonly flightActive: boolean;
  readonly labelOverlayRef: React.MutableRefObject<HTMLDivElement | null>;
}

function StarMapScene(props: StarMapSceneProps) {
  const { scene, sceneScale } = props;
  const { camera, gl, invalidate, size } = useThree();
  const toScene = useCallback((pos: SpaceBody["pos"]): Vec3 => {
    const [x, y, z] = spaceToScene(pos);
    return [x * sceneScale, y * sceneScale, z * sceneScale];
  }, [sceneScale]);

  const selectedId = props.selection?.kind === "location" ? props.selection.id : null;
  const selectedBody = selectedId ? scene.bodies.find((b) => b.id === selectedId) : undefined;
  const instanced = scene.bodies.length > INSTANCING_THRESHOLD;

  const resources = useMemo(() => {
    const starGeometry = new THREE.BufferGeometry();
    starGeometry.setAttribute("position", new THREE.BufferAttribute(generateStarfield(1800, 600), 3));
    const starMaterial = new THREE.PointsMaterial({ color: "#c8d4ff", size: 1.4, sizeAttenuation: false, transparent: true, opacity: 0.75, depthWrite: false });
    const bodyGeometry = new THREE.SphereGeometry(0.09, 16, 12);
    const vehicleGeometry = new THREE.OctahedronGeometry(0.09);
    const bodyMaterial = new THREE.MeshBasicMaterial({ color: SCENE_COLORS.body });
    const capitalMaterial = new THREE.MeshBasicMaterial({ color: SCENE_COLORS.bodyCapital });
    const selectedMaterial = new THREE.MeshBasicMaterial({ color: SCENE_COLORS.bodySelected });
    const vehicleMaterial = new THREE.MeshBasicMaterial({ color: SCENE_COLORS.vehicle });
    const sunGeometry = new THREE.SphereGeometry(0.35, 32, 24);
    const sunMaterial = new THREE.MeshBasicMaterial({ color: SCENE_COLORS.star });
    const glowGeometry = new THREE.SphereGeometry(0.6, 32, 24);
    const glowMaterial = new THREE.MeshBasicMaterial({ color: SCENE_COLORS.starGlow, transparent: true, opacity: 0.18, depthWrite: false, blending: THREE.AdditiveBlending });
    const endpointGeometry = new THREE.RingGeometry(0.13, 0.17, 32);
    const endpointMaterial = new THREE.MeshBasicMaterial({ color: SCENE_COLORS.routeActive, transparent: true, opacity: 0.7, side: THREE.DoubleSide, depthWrite: false });
    const orbitMaterial = new THREE.LineBasicMaterial({ color: SCENE_COLORS.orbit, transparent: true, opacity: 0.45, depthWrite: false });
    const ringMaterial = new THREE.LineDashedMaterial({ color: SCENE_COLORS.ring, dashSize: 0.15, gapSize: 0.1, transparent: true, opacity: 0.6, depthWrite: false });
    const planeGeometry = new THREE.PlaneGeometry(SCENE_RADIUS * 40, SCENE_RADIUS * 40);
    const planeMaterial = new THREE.MeshBasicMaterial({ visible: false, side: THREE.DoubleSide });
    // 亮度迷雾材质：主角视角传闻半亮；作者视角传闻淡灰、隐藏暗灰。
    const rumoredPovMaterial = new THREE.MeshBasicMaterial({ color: SCENE_COLORS.body, transparent: true, opacity: 0.48, depthWrite: false });
    const rumoredAuthorMaterial = new THREE.MeshBasicMaterial({ color: SCENE_COLORS.muted, transparent: true, opacity: 0.62, depthWrite: false });
    const hiddenAuthorMaterial = new THREE.MeshBasicMaterial({ color: SCENE_COLORS.muted, transparent: true, opacity: 0.32, depthWrite: false });
    return {
      starGeometry, starMaterial, bodyGeometry, vehicleGeometry, bodyMaterial, capitalMaterial, selectedMaterial, vehicleMaterial,
      sunGeometry, sunMaterial, glowGeometry, glowMaterial, endpointGeometry, endpointMaterial, orbitMaterial, ringMaterial,
      planeGeometry, planeMaterial, rumoredPovMaterial, rumoredAuthorMaterial, hiddenAuthorMaterial,
    };
  }, []);
  useEffect(() => () => {
    for (const value of Object.values(resources)) value.dispose();
  }, [resources]);

  // 示意轨道：星系图里围绕中心恒星的圆环（数据平面 xy，最多 200 条）。
  const orbits = useMemo(() => {
    if (!props.showCentralStar) return [] as THREE.LineLoop[];
    return scene.bodies
      .filter((b) => !b.isVehicle && Math.hypot(b.pos.x, b.pos.y) > 1e-6)
      .slice(0, 200)
      .map((b) => {
        const r = Math.hypot(b.pos.x, b.pos.y);
        const pts = sampleEllipse({ x: 0, y: 0, z: b.pos.z }, r, r, 128).map((p) => toScene(p));
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute("position", new THREE.Float32BufferAttribute(pts.flat(), 3));
        return new THREE.LineLoop(geometry, resources.orbitMaterial);
      });
  }, [props.showCentralStar, scene.bodies, toScene, resources.orbitMaterial]);
  useEffect(() => () => orbits.forEach((o) => o.geometry.dispose()), [orbits]);

  // 距离环：以选中天体为中心 1 / 5 / 10 个单位。
  const distanceRings = useMemo(() => {
    if (!selectedBody) return [] as Array<{ r: number; line: THREE.LineLoop; labelPos: Vec3 }>;
    return [1, 5, 10].map((r) => {
      const pts = sampleEllipse(selectedBody.pos, r, r, 128).map((p) => toScene(p));
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(pts.flat(), 3));
      const line = new THREE.LineLoop(geometry, resources.ringMaterial);
      line.computeLineDistances();
      return { r, line, labelPos: toScene({ x: selectedBody.pos.x + r, y: selectedBody.pos.y, z: selectedBody.pos.z }) };
    });
  }, [selectedBody, toScene, resources.ringMaterial]);
  useEffect(() => () => distanceRings.forEach((ring) => ring.line.geometry.dispose()), [distanceRings]);

  // 大量天体：InstancedMesh。
  const instancedMesh = useMemo(() => {
    if (!instanced) return null;
    const mesh = new THREE.InstancedMesh(resources.bodyGeometry, resources.bodyMaterial, scene.bodies.length);
    const m = new THREE.Matrix4();
    scene.bodies.forEach((body, i) => {
      const [x, y, z] = toScene(body.pos);
      m.makeTranslation(x, y, z);
      mesh.setMatrixAt(i, m);
    });
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    return mesh;
  }, [instanced, scene.bodies, toScene, resources.bodyGeometry, resources.bodyMaterial]);
  useEffect(() => () => instancedMesh?.dispose(), [instancedMesh]);

  const labeledBodies = useMemo(() => {
    if (!instanced) return scene.bodies;
    return scene.bodies
      .filter((b) => b.id === selectedId || b.childMapId || b.kind === "capital" || props.measureIds.includes(b.id))
      .slice(0, MAX_INSTANCED_LABELS);
  }, [instanced, scene.bodies, selectedId, props.measureIds]);

  // 拖放拾取：射线与数据平面（场景 y = 0）求交。
  useEffect(() => {
    const raycaster = new THREE.Raycaster();
    const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
    const hit = new THREE.Vector3();
    props.pickRef.current = (clientX, clientY) => {
      const rect = gl.domElement.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return null;
      raycaster.setFromCamera(new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1), camera);
      return raycaster.ray.intersectPlane(plane, hit) ? [hit.x, hit.y, hit.z] : null;
    };
    return () => {
      props.pickRef.current = null;
    };
  }, [camera, gl, props.pickRef]);

  useEffect(() => {
    const controls = props.controlsRef.current;
    if (controls) controls.enabled = !props.flightActive;
    if (props.flightActive) invalidate();
  }, [props.flightActive, props.controlsRef, invalidate]);

  // 航线流动、镜头飞行、坐标轴指示器（逐帧直接改对象 / DOM，不触发重渲染）。
  const lineRefs = useRef(new Map<string, { material: { dashOffset: number } }>());
  const anyActiveRoute = scene.routes.some((r) => props.highlightedEdgeIds?.has(r.id) || (props.selection?.kind === "edge" && props.selection.id === r.id));
  const axisVec = useMemo(() => new THREE.Vector3(), []);
  const projVec = useMemo(() => new THREE.Vector3(), []);
  const fromPos = useMemo(() => new THREE.Vector3(), []);
  const toPos = useMemo(() => new THREE.Vector3(), []);
  const bodyPosMap = useMemo(
    () => new Map(labeledBodies.map((b) => [b.id, toScene(b.pos)])),
    [labeledBodies, toScene],
  );
  const ringPosMap = useMemo(
    () => new Map(distanceRings.map((ring) => [String(ring.r), ring.labelPos])),
    [distanceRings],
  );
  useEffect(() => {
    invalidate();
  }, [invalidate, labeledBodies, distanceRings, size.width, size.height]);

  useFrame((_state, delta) => {
    if (anyActiveRoute && !props.reducedMotion) {
      for (const [id, line] of lineRefs.current) {
        const active = props.highlightedEdgeIds?.has(id) || (props.selection?.kind === "edge" && props.selection.id === id);
        if (active) line.material.dashOffset -= delta * 0.6;
      }
      invalidate();
    }
    const target = props.flightTargetRef.current;
    const controls = props.controlsRef.current;
    const controller = props.flightControllerRef.current;
    if (props.flightActive && target && controls && controller) {
      const t = easeInOutCubic(controller.getSegmentProgress());
      fromPos.set(...target.fromPos).lerp(toPos.set(...target.toPos), t);
      const tx = target.fromTarget[0] + (target.toTarget[0] - target.fromTarget[0]) * t;
      const ty = target.fromTarget[1] + (target.toTarget[1] - target.fromTarget[1]) * t;
      const tz = target.fromTarget[2] + (target.toTarget[2] - target.fromTarget[2]) * t;
      void controls.setLookAt(fromPos.x, fromPos.y, fromPos.z, tx, ty, tz, false);
      invalidate();
    }
    const overlay = props.labelOverlayRef.current;
    if (overlay && size.width > 0 && size.height > 0) {
      const nodes = overlay.querySelectorAll<HTMLElement>("[data-star-label]");
      for (const el of nodes) {
        const key = el.getAttribute("data-star-label") ?? "";
        const isRing = key.startsWith("ring:");
        const id = key.slice(5);
        const pos = isRing ? ringPosMap.get(id) : bodyPosMap.get(id);
        if (!pos) continue;
        projVec.set(pos[0], pos[1], pos[2]).project(camera);
        if (projVec.z < -1 || projVec.z > 1) {
          if (el.style.opacity !== "0") {
            el.style.opacity = "0";
            el.style.pointerEvents = "none";
          }
          continue;
        }
        const sx = (projVec.x * 0.5 + 0.5) * size.width;
        const sy = (-projVec.y * 0.5 + 0.5) * size.height;
        el.style.transform = `translate3d(${(sx + 10).toFixed(1)}px, ${(sy - 10).toFixed(1)}px, 0)`;
        if (el.style.opacity !== "1") {
          el.style.opacity = "1";
          el.style.pointerEvents = isRing ? "none" : "auto";
        }
      }
    }
    const svg = props.axisRef.current;
    if (svg) {
      // 数据轴 → 场景轴：x → (1,0,0)，y → (0,0,-1)，z → (0,1,0)，再投影到相机屏幕平面。
      const axes: Array<[string, Vec3]> = [["x", [1, 0, 0]], ["y", [0, 0, -1]], ["z", [0, 1, 0]]];
      for (const [name, v] of axes) {
        axisVec.set(...v).transformDirection(camera.matrixWorldInverse);
        const x2 = axisVec.x * 16;
        const y2 = -axisVec.y * 16;
        const line = svg.querySelector(`[data-axis="${name}"]`);
        const label = svg.querySelector(`[data-axis-label="${name}"]`);
        line?.setAttribute("x2", x2.toFixed(1));
        line?.setAttribute("y2", y2.toFixed(1));
        label?.setAttribute("x", (x2 * 1.2 - 2).toFixed(1));
        label?.setAttribute("y", (y2 * 1.2 + 2).toFixed(1));
      }
    }
  });

  const bodyHandlers = (body: SpaceBody) => ({
    onClick: (event: ThreeEvent<MouseEvent>) => {
      event.stopPropagation();
      props.onBodyClick(body);
    },
    onDoubleClick: (event: ThreeEvent<MouseEvent>) => {
      event.stopPropagation();
      props.onBodyDoubleClick(body);
    },
  });

  const bodyById = new Map(scene.bodies.map((b) => [b.id, b]));
  const measurePoints = props.measureIds.length === 2
    ? props.measureIds.map((id) => bodyById.get(id)).filter((b): b is SpaceBody => Boolean(b)).map((b) => toScene(b.pos))
    : [];

  return (
    <group>
      <points geometry={resources.starGeometry} material={resources.starMaterial} raycast={() => null} />

      <mesh
        geometry={resources.planeGeometry}
        material={resources.planeMaterial}
        rotation={[-Math.PI / 2, 0, 0]}
        onClick={(event) => {
          if (event.delta > 4) return;
          props.onEmptyClick([event.point.x, event.point.y, event.point.z]);
        }}
      />

      {props.showCentralStar ? (
        <group>
          <mesh geometry={resources.sunGeometry} material={resources.sunMaterial} raycast={() => null} />
          <mesh geometry={resources.glowGeometry} material={resources.glowMaterial} raycast={() => null} />
        </group>
      ) : null}

      {orbits.map((orbit, i) => <primitive key={i} object={orbit} raycast={() => null} />)}

      {distanceRings.map((ring) => (
        <group key={ring.r}>
          <primitive object={ring.line} raycast={() => null} />
        </group>
      ))}

      {scene.routes.map((route) => {
        const a = bodyById.get(route.fromId);
        const b = bodyById.get(route.toId);
        if (!a || !b) return null;
        const active = Boolean(props.highlightedEdgeIds?.has(route.id) || (props.selection?.kind === "edge" && props.selection.id === route.id));
        const pa = toScene(a.pos);
        const pb = toScene(b.pos);
        return (
          <group key={route.id}>
            <Line
              ref={(line) => {
                if (line) lineRefs.current.set(route.id, line as unknown as { material: { dashOffset: number } });
                else lineRefs.current.delete(route.id);
              }}
              points={[pa, pb]}
              color={active ? SCENE_COLORS.routeActive : SCENE_COLORS.route}
              lineWidth={active ? 2.4 : 1.4}
              dashed={route.jump || active}
              dashSize={0.25}
              gapSize={route.jump ? 0.18 : 0.08}
              transparent
              opacity={active ? 1 : 0.7}
              onClick={(event) => {
                event.stopPropagation();
                props.onRouteClick(route.id);
              }}
            />
            {route.jump ? (
              <>
                <mesh position={pa} rotation={[-Math.PI / 2, 0, 0]} geometry={resources.endpointGeometry} material={resources.endpointMaterial} raycast={() => null} />
                <mesh position={pb} rotation={[-Math.PI / 2, 0, 0]} geometry={resources.endpointGeometry} material={resources.endpointMaterial} raycast={() => null} />
              </>
            ) : null}
          </group>
        );
      })}

      {scene.voyages.map((voyage) => {
        const highlighted = selectedId === voyage.fromId || selectedId === voyage.toId;
        return (
          <group key={voyage.id}>
            <Line
              points={voyage.points.map((p) => toScene(p))}
              color={SCENE_COLORS.routeActive}
              lineWidth={highlighted ? 2.2 : 1}
              transparent
              opacity={highlighted ? 0.95 : voyage.active ? 0.5 : 0.35}
              dashed={voyage.jump}
              dashSize={0.2}
              gapSize={0.15}
              raycast={() => null}
            />
            {voyage.active && voyage.traveled && voyage.traveled.length >= 2 ? (
              <Line
                points={voyage.traveled.map((p) => toScene(p))}
                color={SCENE_COLORS.traveled}
                lineWidth={2.6}
                transparent
                opacity={0.95}
                raycast={() => null}
              />
            ) : null}
            {voyage.active && voyage.vesselPos ? (
              <mesh position={toScene(voyage.vesselPos)} geometry={resources.vehicleGeometry} scale={1.5} raycast={() => null}>
                <meshBasicMaterial color={SCENE_COLORS.vesselActive} transparent opacity={voyage.vesselOpacity ?? 1} depthWrite={false} />
              </mesh>
            ) : null}
          </group>
        );
      })}

      {measurePoints.length === 2 ? (
        <Line points={measurePoints} color={SCENE_COLORS.measure} lineWidth={1.6} dashed dashSize={0.18} gapSize={0.12} raycast={() => null} />
      ) : null}

      {instancedMesh ? (
        <primitive
          object={instancedMesh}
          onClick={(event: ThreeEvent<MouseEvent>) => {
            if (event.instanceId === undefined) return;
            event.stopPropagation();
            const body = scene.bodies[event.instanceId];
            if (body) props.onBodyClick(body);
          }}
          onDoubleClick={(event: ThreeEvent<MouseEvent>) => {
            if (event.instanceId === undefined) return;
            event.stopPropagation();
            const body = scene.bodies[event.instanceId];
            if (body) props.onBodyDoubleClick(body);
          }}
        />
      ) : (
        scene.bodies.map((body) => {
          const selected = body.id === selectedId || props.measureIds.includes(body.id);
          const look = resolveSpaceBodyAppearance(body.disclosure, scene.perspectiveMode);
          const fogMaterial = body.disclosure === "revealed"
            ? null
            : body.disclosure === "rumored"
              ? (scene.perspectiveMode === "pov" ? resources.rumoredPovMaterial : resources.rumoredAuthorMaterial)
              : resources.hiddenAuthorMaterial;
          const material = selected
            ? resources.selectedMaterial
            : fogMaterial ?? (body.isVehicle ? resources.vehicleMaterial : body.kind === "capital" ? resources.capitalMaterial : resources.bodyMaterial);
          const center = toScene(body.pos);
          return (
            <group key={body.id}>
              <mesh
                position={center}
                geometry={body.isVehicle ? resources.vehicleGeometry : resources.bodyGeometry}
                material={material}
                scale={selected ? 1.4 : 1}
                {...bodyHandlers(body)}
              />
              {look.dashedRing ? (
                <Line
                  points={circlePoints(center, 0.2)}
                  color={look.muted ? SCENE_COLORS.muted : SCENE_COLORS.ring}
                  lineWidth={1}
                  dashed
                  dashSize={0.05}
                  gapSize={0.04}
                  transparent
                  opacity={0.8}
                  raycast={() => null}
                />
              ) : null}
            </group>
          );
        })
      )}
    </group>
  );
}
