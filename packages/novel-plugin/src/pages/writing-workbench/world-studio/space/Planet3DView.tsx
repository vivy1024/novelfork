/**
 * 星球（3D）视图：可旋转立体星球、经纬网、子图经纬框与球面地点标记。
 *
 * - 先探测 WebGL；不可用、运行中 `webglcontextlost` 或 R3F 渲染异常时无缝换成 `FallbackSpaceView`；
 * - 贴图：`bundled-earth` 用随包离线地球图，`procedural` 用种子噪声离屏生成，`asset` 用媒体库授权 URL；
 * - 一圈菲涅尔边缘光大气（轻量 ShaderMaterial），不做云层动画与粒子特效；
 * - 中文标签全部走 drei `<Html>` + 系统字体（不使用会联网拉字体的 Text 组件），背面自动淡出；
 * - 双击子图经纬框：600ms 镜头对正 + 180ms 淡入后钻入（可跳过；减少动效时 160ms 直接淡入）；
 * - 组件卸载时显式释放自建的贴图 / 几何体 / 材质。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import * as THREE from "three";
import { Canvas, useFrame, useThree, type ThreeEvent } from "@react-three/fiber";
import { CameraControls } from "@react-three/drei";
import { Crosshair, Globe2, Grid3X3, MapPin, RotateCcw } from "lucide-react";

import { useAuthorizedMediaUrl } from "@/hooks/use-api";
import type { MapMotionProfile } from "../map-motion";
import type { AtlasSelection } from "../atlas-view-contracts";
import type { MapNode, WorldAtlasDocument, WorldProjectionResult } from "../world-map-client-types";
import { planCameraFlight, useCameraFlight, easeInOutCubic } from "./camera-flight";
import {
  BUNDLED_EARTH_TEXTURE_URL,
  buildSpaceSceneData,
  FallbackSpaceView,
  hasTrayDrag,
  readTrayDragLocationId,
  SpaceFlightOverlay,
  SpaceToolButton,
  type PlanetChildFrame,
  type PlanetMarker,
  type SpacePlacementPayload,
} from "./FallbackSpaceView";
import {
  cartesianToLatLon,
  clampPosPlanet,
  createProceduralPlanetCanvas,
  isPointFacingCamera,
  latLonBoundsCenter,
  latLonToCartesian,
  sampleLatLonRect,
  unwrapLonRange,
  type Vec3,
} from "./space-math";
import { detectWebGLSupport, watchWebGLContextLoss, WebGLErrorBoundary } from "./webgl-support";

export type { SpacePlacementPayload } from "./FallbackSpaceView";

/** 3D 星球 / 3D 星图与壳层通信的统一 Props。 */
export interface Planet3DViewProps {
  readonly bookId: string;
  readonly doc: WorldAtlasDocument;
  readonly currentMap: MapNode;
  readonly projection: WorldProjectionResult | null;
  readonly perspectiveMode: "author" | "pov";
  readonly selection: AtlasSelection;
  readonly onSelectionChange: (next: AtlasSelection) => void;
  readonly highlightedEdgeIds?: ReadonlySet<string>;
  readonly motion: MapMotionProfile;
  /** 落点：星球为 `{ lat, lon }`，星图为 `{ x, y, z }` + 单位。 */
  readonly onPlaceLocation: (locationId: string, payload: SpacePlacementPayload) => void;
  readonly onDrillIntoMap: (targetMapId: string) => void;
  /** 用户点击「跳过动画」时通知壳层（可选）。 */
  readonly onSkipFlight?: () => void;
  /** 托盘「落点模式」当前待放置的地点；未传时，开启视图内落点模式后放置当前选中地点。 */
  readonly placementLocationId?: string | null;
  readonly bottomRightSlot?: ReactNode;
}

/** 3D 场景配色：WebGL 着色器无法读取 CSS 令牌，这里集中定义一份与「夜空」语义一致的常量。 */
const SCENE_COLORS = {
  background: "#0b1020",
  atmosphere: new THREE.Color("#7fb2ff"),
  marker: "#e8b04a",
  markerSelected: "#ffffff",
  frame: "#8fc3ff",
  frameHover: "#d4e7ff",
  graticule: "#d6e2ff",
} as const;

const PLANET_MIN_DISTANCE = 1.28;
const PLANET_MAX_DISTANCE = 4.8;
const DEFAULT_CAMERA: Vec3 = latLonToCartesian(26, 108, 3.0);

type TextureMode = "auto" | "bundled-earth" | "procedural";

export function Planet3DView(props: Planet3DViewProps) {
  const { bookId, currentMap, motion, onDrillIntoMap, onSkipFlight, bottomRightSlot } = props;
  const support = useMemo(() => detectWebGLSupport(), []);
  const [failure, setFailure] = useState<string | null>(null);
  const [textureMode, setTextureMode] = useState<TextureMode>("auto");
  const [showGraticule, setShowGraticule] = useState(true);
  const [placeMode, setPlaceMode] = useState(false);
  const controlsRef = useRef<CameraControls | null>(null);
  const pickRef = useRef<((clientX: number, clientY: number) => { lat: number; lon: number } | null) | null>(null);
  const flightTargetRef = useRef<{ from: Vec3; to: Vec3 } | null>(null);
  const flight = useCameraFlight();
  const unwatchRef = useRef<(() => void) | null>(null);
  const labelOverlayRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => () => unwatchRef.current?.(), []);

  const planetFrame = currentMap.frame.kind === "planet" ? currentMap.frame : null;
  const assetUrl = planetFrame?.textureKind === "asset" && planetFrame.textureAssetId
    ? `/api/books/${encodeURIComponent(bookId)}/media-assets/${encodeURIComponent(planetFrame.textureAssetId)}/content`
    : null;
  const authorizedAssetUrl = useAuthorizedMediaUrl(assetUrl);
  const effectiveKind = textureMode === "auto" ? planetFrame?.textureKind ?? "procedural" : textureMode;
  const textureUrl = effectiveKind === "bundled-earth" ? BUNDLED_EARTH_TEXTURE_URL : effectiveKind === "asset" ? authorizedAssetUrl : null;
  const seed = planetFrame?.textureSeed ?? 1;

  const armedLocationId = props.placementLocationId
    ?? (placeMode && props.selection?.kind === "location" ? props.selection.id : null);

  const scene = useMemo(
    () => buildSpaceSceneData(props.doc, currentMap, props.projection, props.perspectiveMode),
    [props.doc, currentMap, props.projection, props.perspectiveMode],
  );

  const drillIntoFrame = useCallback((frame: PlanetChildFrame) => {
    if (flight.active) return;
    const plan = planCameraFlight({ from: "planet-3d", to: "2d", direction: "drill", reduced: motion.reduced });
    const camera = controlsRef.current?.camera;
    if (plan.cameraFlight && camera) {
      const center = latLonBoundsCenter(frame.bounds);
      const [west, east] = unwrapLonRange(frame.bounds);
      const span = Math.max(frame.bounds.maxLat - frame.bounds.minLat, east - west);
      const distance = Math.min(3, Math.max(1.35, PLANET_MIN_DISTANCE + span / 60));
      flightTargetRef.current = {
        from: [camera.position.x, camera.position.y, camera.position.z],
        to: latLonToCartesian(center.lat, center.lon, distance),
      };
    } else {
      flightTargetRef.current = null;
    }
    flight.start(plan, () => {
      flightTargetRef.current = null;
      onDrillIntoMap(frame.mapId);
    });
  }, [flight, motion.reduced, onDrillIntoMap]);

  const fallback = (reason?: string) => (
    <FallbackSpaceView
      mode="planet-3d"
      doc={props.doc}
      currentMap={currentMap}
      projection={props.projection}
      perspectiveMode={props.perspectiveMode}
      selection={props.selection}
      onSelectionChange={props.onSelectionChange}
      highlightedEdgeIds={props.highlightedEdgeIds}
      onPlaceLocation={props.onPlaceLocation}
      onDrillIntoMap={onDrillIntoMap}
      textureUrl={textureUrl}
      placementLocationId={armedLocationId}
      reason={reason}
      bottomRightSlot={bottomRightSlot}
    />
  );

  if (!support.supported || failure) return fallback(failure ?? support.reason);

  const fadeMs = flight.plan?.segments.find((seg) => seg.phase === "fading")?.durationMs ?? 160;

  return (
    <div
      className="relative size-full min-h-0 overflow-hidden"
      style={{ background: SCENE_COLORS.background }}
      data-testid="planet-3d-view"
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
        if (hit) props.onPlaceLocation(id, { kind: "planet", pos: clampPosPlanet(hit.lat, hit.lon) });
      }}
    >
      <WebGLErrorBoundary fallback={(reason) => fallback(reason)} onError={setFailure}>
        <Canvas
          frameloop="demand"
          dpr={[1, 2]}
          camera={{ fov: 40, near: 0.01, far: 100, position: DEFAULT_CAMERA }}
          gl={{ antialias: true, powerPreference: "default" }}
          onCreated={({ gl }) => {
            unwatchRef.current?.();
            unwatchRef.current = watchWebGLContextLoss(gl.domElement, (reason) => setFailure(reason));
          }}
        >
          <ambientLight intensity={1.1} />
          <directionalLight position={[4, 2, 3]} intensity={1.4} />
          <CameraControls
            ref={controlsRef}
            makeDefault
            minDistance={PLANET_MIN_DISTANCE}
            maxDistance={PLANET_MAX_DISTANCE}
            smoothTime={0.18}
            draggingSmoothTime={0.08}
            truckSpeed={0}
          />
          <PlanetScene
            textureKind={effectiveKind}
            textureUrl={textureUrl}
            seed={seed}
            markers={scene.planetMarkers}
            frames={scene.planetFrames}
            showGraticule={showGraticule}
            selection={props.selection}
            armedLocationId={armedLocationId}
            onSelect={props.onSelectionChange}
            onPlace={(locationId, lat, lon) => props.onPlaceLocation(locationId, { kind: "planet", pos: clampPosPlanet(lat, lon) })}
            onDrillFrame={drillIntoFrame}
            onDrillMarker={(mapId) => onDrillIntoMap(mapId)}
            pickRef={pickRef}
            controlsRef={controlsRef}
            flightTargetRef={flightTargetRef}
            flightControllerRef={flight.controllerRef}
            flightActive={flight.phase === "flying"}
            labelOverlayRef={labelOverlayRef}
          />
        </Canvas>
      </WebGLErrorBoundary>

      {/* 同级 DOM 中文标签投影层：避免 drei <Html> 内部 createRoot 在 React 19 下卸载竞态 */}
      <div ref={labelOverlayRef} className="pointer-events-none absolute inset-0 z-[5] overflow-hidden" aria-label="星球地名标签">
        {scene.planetFrames.map((frame) => (
          <div
            key={`frame-${frame.mapId}`}
            data-planet-label={`frame:${frame.mapId}`}
            className="pointer-events-none absolute left-0 top-0 whitespace-nowrap rounded-md bg-card/85 px-1.5 py-0.5 text-2xs text-foreground shadow-sm will-change-transform"
            style={{ opacity: 0 }}
          >
            {frame.name}
          </div>
        ))}
        {scene.planetMarkers.map((marker) => {
          const selected = props.selection?.kind === "location" && props.selection.id === marker.id;
          return (
            <div
              key={marker.id}
              data-planet-label={`marker:${marker.id}`}
              role="button"
              tabIndex={0}
              onClick={() => props.onSelectionChange({ kind: "location", id: marker.id })}
              onDoubleClick={() => {
                if (marker.childMapId) onDrillIntoMap(marker.childMapId);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") props.onSelectionChange({ kind: "location", id: marker.id });
              }}
              className={`pointer-events-auto absolute left-0 top-0 cursor-pointer whitespace-nowrap rounded-md px-1.5 py-0.5 text-2xs shadow-sm transition-opacity duration-150 ease-out will-change-transform ${
                selected ? "bg-primary text-primary-foreground" : "bg-card/90 text-foreground"
              }`}
              style={{ opacity: 0 }}
            >
              {marker.name}
            </div>
          );
        })}
      </div>

      <div className="absolute left-3 top-3 z-10 flex items-center gap-0.5 rounded-lg border border-border bg-card/92 p-0.5 shadow-sm backdrop-blur" data-testid="planet-3d-toolbar">
        <SpaceToolButton
          label={effectiveKind === "bundled-earth" ? "切换为程序化星球预览" : "切换为地球贴图预览"}
          active={textureMode !== "auto"}
          onClick={() => setTextureMode((mode) => (mode === "auto"
            ? (effectiveKind === "bundled-earth" ? "procedural" : "bundled-earth")
            : "auto"))}
        >
          <Globe2 className="size-3.5" />
          <span>{effectiveKind === "bundled-earth" ? "地球" : effectiveKind === "asset" ? "贴图" : "程序化"}</span>
        </SpaceToolButton>
        <SpaceToolButton label="经纬网" active={showGraticule} onClick={() => setShowGraticule((v) => !v)}>
          <Grid3X3 className="size-3.5" />
        </SpaceToolButton>
        <SpaceToolButton
          label={props.placementLocationId ? "托盘落点模式进行中：点击球面放置" : "落点模式：点击球面放置当前选中地点"}
          active={placeMode || Boolean(props.placementLocationId)}
          onClick={() => setPlaceMode((v) => !v)}
        >
          {armedLocationId ? <Crosshair className="size-3.5" /> : <MapPin className="size-3.5" />}
        </SpaceToolButton>
        <SpaceToolButton
          label="重置视角"
          onClick={() => void controlsRef.current?.setLookAt(...DEFAULT_CAMERA, 0, 0, 0, !motion.reduced)}
        >
          <RotateCcw className="size-3.5" />
        </SpaceToolButton>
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

interface PlanetSceneProps {
  readonly textureKind: "bundled-earth" | "procedural" | "asset";
  readonly textureUrl: string | null;
  readonly seed: number;
  readonly markers: readonly PlanetMarker[];
  readonly frames: readonly PlanetChildFrame[];
  readonly showGraticule: boolean;
  readonly selection: AtlasSelection;
  readonly armedLocationId: string | null;
  readonly onSelect: (next: AtlasSelection) => void;
  readonly onPlace: (locationId: string, lat: number, lon: number) => void;
  readonly onDrillFrame: (frame: PlanetChildFrame) => void;
  readonly onDrillMarker: (mapId: string) => void;
  readonly pickRef: React.MutableRefObject<((clientX: number, clientY: number) => { lat: number; lon: number } | null) | null>;
  readonly controlsRef: React.MutableRefObject<CameraControls | null>;
  readonly flightTargetRef: React.MutableRefObject<{ from: Vec3; to: Vec3 } | null>;
  readonly flightControllerRef: ReturnType<typeof useCameraFlight>["controllerRef"];
  readonly flightActive: boolean;
  readonly labelOverlayRef: React.MutableRefObject<HTMLDivElement | null>;
}

function usePlanetTexture(kind: PlanetSceneProps["textureKind"], url: string | null, seed: number): THREE.Texture | null {
  const invalidate = useThree((state) => state.invalidate);
  const [texture, setTexture] = useState<THREE.Texture | null>(null);
  useEffect(() => {
    let disposed = false;
    let created: THREE.Texture | null = null;
    if (kind === "procedural" || !url) {
      const canvas = createProceduralPlanetCanvas(seed, 1024, 512);
      if (canvas) {
        created = new THREE.CanvasTexture(canvas);
        created.colorSpace = THREE.SRGBColorSpace;
        created.anisotropy = 4;
        setTexture(created);
        invalidate();
      }
    } else {
      const loader = new THREE.TextureLoader();
      loader.load(url, (loaded) => {
        if (disposed) {
          loaded.dispose();
          return;
        }
        loaded.colorSpace = THREE.SRGBColorSpace;
        loaded.anisotropy = 4;
        created = loaded;
        setTexture(loaded);
        invalidate();
      });
    }
    return () => {
      disposed = true;
      created?.dispose();
      setTexture(null);
    };
  }, [kind, url, seed, invalidate]);
  return texture;
}

const ATMOSPHERE_VERTEX = /* glsl */ `
varying vec3 vNormal;
varying vec3 vView;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vNormal = normalize(normalMatrix * normal);
  vView = normalize(-mv.xyz);
  gl_Position = projectionMatrix * mv;
}
`;

const ATMOSPHERE_FRAGMENT = /* glsl */ `
uniform vec3 uColor;
varying vec3 vNormal;
varying vec3 vView;
void main() {
  float rim = 1.0 - max(dot(vNormal, vView), 0.0);
  float intensity = pow(rim, 3.0) * 0.55;
  gl_FragColor = vec4(uColor, intensity);
}
`;

function buildGraticuleGeometry(): THREE.BufferGeometry {
  const positions: number[] = [];
  const r = 1.002;
  const pushSeg = (a: Vec3, b: Vec3) => positions.push(...a, ...b);
  for (let lon = -180; lon < 180; lon += 30) {
    for (let lat = -84; lat < 84; lat += 4) pushSeg(latLonToCartesian(lat, lon, r), latLonToCartesian(lat + 4, lon, r));
  }
  for (let lat = -60; lat <= 60; lat += 30) {
    for (let lon = -180; lon < 180; lon += 4) pushSeg(latLonToCartesian(lat, lon, r), latLonToCartesian(lat, lon + 4, r));
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  return geometry;
}

/** 子图经纬框的球面补丁几何（用于悬停 / 双击拾取与半透明高亮）。 */
function buildFramePatchGeometry(frame: PlanetChildFrame, radius = 1.003): THREE.BufferGeometry {
  const [west, east] = unwrapLonRange(frame.bounds);
  const latSteps = Math.max(2, Math.ceil((frame.bounds.maxLat - frame.bounds.minLat) / 4));
  const lonSteps = Math.max(2, Math.ceil((east - west) / 4));
  const positions: number[] = [];
  const indices: number[] = [];
  for (let i = 0; i <= latSteps; i += 1) {
    const lat = frame.bounds.minLat + ((frame.bounds.maxLat - frame.bounds.minLat) * i) / latSteps;
    for (let j = 0; j <= lonSteps; j += 1) {
      positions.push(...latLonToCartesian(lat, west + ((east - west) * j) / lonSteps, radius));
    }
  }
  const row = lonSteps + 1;
  for (let i = 0; i < latSteps; i += 1) {
    for (let j = 0; j < lonSteps; j += 1) {
      const a = i * row + j;
      indices.push(a, a + 1, a + row, a + 1, a + row + 1, a + row);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  return geometry;
}

function PlanetScene(props: PlanetSceneProps) {
  const { camera, gl, invalidate } = useThree();
  const texture = usePlanetTexture(props.textureKind, props.textureUrl, props.seed);
  const [hoveredFrameId, setHoveredFrameId] = useState<string | null>(null);

  const resources = useMemo(() => {
    const sphere = new THREE.SphereGeometry(1, 64, 48);
    const globeMaterial = new THREE.MeshStandardMaterial({ color: "#ffffff", roughness: 1, metalness: 0 });
    const atmosphereGeometry = new THREE.SphereGeometry(1.02, 64, 48);
    const atmosphereMaterial = new THREE.ShaderMaterial({
      vertexShader: ATMOSPHERE_VERTEX,
      fragmentShader: ATMOSPHERE_FRAGMENT,
      uniforms: { uColor: { value: SCENE_COLORS.atmosphere } },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const graticule = buildGraticuleGeometry();
    const graticuleMaterial = new THREE.LineBasicMaterial({ color: SCENE_COLORS.graticule, transparent: true, opacity: 0.22, depthWrite: false });
    const markerGeometry = new THREE.SphereGeometry(0.012, 12, 8);
    const markerMaterial = new THREE.MeshBasicMaterial({ color: SCENE_COLORS.marker });
    const markerSelectedMaterial = new THREE.MeshBasicMaterial({ color: SCENE_COLORS.markerSelected });
    return { sphere, globeMaterial, atmosphereGeometry, atmosphereMaterial, graticule, graticuleMaterial, markerGeometry, markerMaterial, markerSelectedMaterial };
  }, []);

  useEffect(() => () => {
    for (const value of Object.values(resources)) value.dispose();
  }, [resources]);

  useEffect(() => {
    resources.globeMaterial.map = texture;
    resources.globeMaterial.color.set(texture ? "#ffffff" : "#3a5b7a");
    resources.globeMaterial.needsUpdate = true;
    invalidate();
  }, [resources, texture, invalidate]);

  const framePatches = useMemo(
    () => props.frames.map((frame) => ({
      frame,
      geometry: buildFramePatchGeometry(frame),
      outline: sampleLatLonRect(frame.bounds, 1.004, 24),
      material: new THREE.MeshBasicMaterial({ color: SCENE_COLORS.frame, transparent: true, opacity: 0.08, depthWrite: false, side: THREE.DoubleSide }),
    })),
    [props.frames],
  );
  useEffect(() => () => {
    for (const patch of framePatches) {
      patch.geometry.dispose();
      patch.material.dispose();
    }
  }, [framePatches]);

  useEffect(() => {
    for (const patch of framePatches) {
      const hovered = patch.frame.mapId === hoveredFrameId;
      patch.material.opacity = hovered ? 0.24 : 0.08;
      patch.material.color.set(hovered ? SCENE_COLORS.frameHover : SCENE_COLORS.frame);
    }
    gl.domElement.style.cursor = hoveredFrameId ? "pointer" : "";
    invalidate();
  }, [framePatches, hoveredFrameId, gl, invalidate]);

  // 托盘拖放：屏幕坐标 → 射线 → 单位球交点 → 经纬度。
  useEffect(() => {
    const raycaster = new THREE.Raycaster();
    const sphere = new THREE.Sphere(new THREE.Vector3(), 1);
    const hit = new THREE.Vector3();
    props.pickRef.current = (clientX, clientY) => {
      const rect = gl.domElement.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return null;
      const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
      raycaster.setFromCamera(ndc, camera);
      if (!raycaster.ray.intersectSphere(sphere, hit)) return null;
      return cartesianToLatLon(hit.x, hit.y, hit.z);
    };
    return () => {
      props.pickRef.current = null;
    };
  }, [camera, gl, props.pickRef]);

  // 标签投影与背面淡出 + 镜头对正飞行（逐帧直接更新同级 DOM，零 React 重渲染与卸载竞态）。
  const markerPositions = useMemo(
    () => new Map(props.markers.map((m) => [m.id, latLonToCartesian(m.pos.lat, m.pos.lon, 1.01)])),
    [props.markers],
  );
  const frameLabelPositions = useMemo(
    () => new Map(props.frames.map((f) => [f.mapId, latLonToCartesian(f.bounds.maxLat, latLonBoundsCenter(f.bounds).lon, 1.01)])),
    [props.frames],
  );
  const projVec = useMemo(() => new THREE.Vector3(), []);
  const tmpFrom = useMemo(() => new THREE.Vector3(), []);
  const tmpTo = useMemo(() => new THREE.Vector3(), []);
  const { size } = useThree();
  useEffect(() => {
    invalidate();
  }, [invalidate, props.markers, props.frames, size.width, size.height]);

  useFrame(() => {
    const cam: Vec3 = [camera.position.x, camera.position.y, camera.position.z];
    const overlay = props.labelOverlayRef.current;
    if (overlay && size.width > 0 && size.height > 0) {
      const nodes = overlay.querySelectorAll<HTMLElement>("[data-planet-label]");
      for (const el of nodes) {
        const key = el.getAttribute("data-planet-label") ?? "";
        const isFrame = key.startsWith("frame:");
        const id = isFrame ? key.slice(6) : key.slice(7);
        const pos = isFrame ? frameLabelPositions.get(id) : markerPositions.get(id);
        if (!pos) continue;
        const facing = isPointFacingCamera(pos, cam, 0.12);
        if (!facing) {
          if (el.style.opacity !== "0") {
            el.style.opacity = "0";
            el.style.pointerEvents = "none";
          }
          continue;
        }
        projVec.set(pos[0], pos[1], pos[2]).project(camera);
        if (projVec.z > 1) {
          if (el.style.opacity !== "0") {
            el.style.opacity = "0";
            el.style.pointerEvents = "none";
          }
          continue;
        }
        const sx = (projVec.x * 0.5 + 0.5) * size.width;
        const sy = (-projVec.y * 0.5 + 0.5) * size.height;
        el.style.transform = isFrame
          ? `translate3d(${sx.toFixed(1)}px, ${(sy - 14).toFixed(1)}px, 0) translate(-50%, -100%)`
          : `translate3d(${(sx + 8).toFixed(1)}px, ${(sy - 10).toFixed(1)}px, 0)`;
        if (el.style.opacity !== "1") {
          el.style.opacity = "1";
          el.style.pointerEvents = isFrame ? "none" : "auto";
        }
      }
    }
    const target = props.flightTargetRef.current;
    const controls = props.controlsRef.current;
    const controller = props.flightControllerRef.current;
    if (props.flightActive && target && controls && controller) {
      const t = easeInOutCubic(controller.getSegmentProgress());
      tmpFrom.set(...target.from);
      tmpTo.set(...target.to);
      const fromLen = tmpFrom.length();
      const toLen = tmpTo.length();
      const dir = tmpFrom.normalize().lerp(tmpTo.normalize(), t).normalize();
      const len = fromLen + (toLen - fromLen) * t;
      void controls.setLookAt(dir.x * len, dir.y * len, dir.z * len, 0, 0, 0, false);
      invalidate();
    }
  });

  useEffect(() => {
    const controls = props.controlsRef.current;
    if (controls) controls.enabled = !props.flightActive;
    if (props.flightActive) invalidate();
  }, [props.flightActive, props.controlsRef, invalidate]);

  const handleGlobeClick = (event: ThreeEvent<MouseEvent>) => {
    if (event.delta > 4) return;
    event.stopPropagation();
    if (props.armedLocationId) {
      const { lat, lon } = cartesianToLatLon(event.point.x, event.point.y, event.point.z);
      props.onPlace(props.armedLocationId, lat, lon);
      return;
    }
    props.onSelect(null);
  };

  const selectedId = props.selection?.kind === "location" ? props.selection.id : null;

  return (
    <group>
      <mesh geometry={resources.sphere} material={resources.globeMaterial} onClick={handleGlobeClick} />
      <mesh geometry={resources.atmosphereGeometry} material={resources.atmosphereMaterial} raycast={() => null} />
      {props.showGraticule ? <lineSegments geometry={resources.graticule} material={resources.graticuleMaterial} raycast={() => null} /> : null}

      {framePatches.map(({ frame, geometry, material, outline }) => (
        <group key={frame.mapId}>
          <mesh
            geometry={geometry}
            material={material}
            onPointerOver={(event) => {
              event.stopPropagation();
              setHoveredFrameId(frame.mapId);
            }}
            onPointerOut={() => setHoveredFrameId((id) => (id === frame.mapId ? null : id))}
            onClick={(event) => {
              if (props.armedLocationId) handleGlobeClick(event);
              else event.stopPropagation();
            }}
            onDoubleClick={(event) => {
              event.stopPropagation();
              props.onDrillFrame(frame);
            }}
          />
          <FrameOutline points={outline} hovered={hoveredFrameId === frame.mapId} />
        </group>
      ))}

      {props.markers.map((marker) => {
        const pos = markerPositions.get(marker.id)!;
        const selected = selectedId === marker.id;
        const select = () => props.onSelect({ kind: "location", id: marker.id });
        return (
          <group key={marker.id}>
            <mesh
              position={pos}
              geometry={resources.markerGeometry}
              material={selected ? resources.markerSelectedMaterial : resources.markerMaterial}
              scale={selected ? 1.5 : 1}
              onClick={(event) => {
                event.stopPropagation();
                select();
              }}
              onDoubleClick={(event) => {
                event.stopPropagation();
                if (marker.childMapId) props.onDrillMarker(marker.childMapId);
              }}
            />
          </group>
        );
      })}
    </group>
  );
}

function FrameOutline({ points, hovered }: { readonly points: readonly Vec3[]; readonly hovered: boolean }) {
  const line = useMemo(() => {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(points.flat(), 3));
    const material = new THREE.LineBasicMaterial({ color: SCENE_COLORS.frame, transparent: true, opacity: 0.9 });
    return new THREE.Line(geometry, material);
  }, [points]);
  useEffect(() => () => {
    line.geometry.dispose();
    (line.material as THREE.Material).dispose();
  }, [line]);
  useEffect(() => {
    (line.material as THREE.LineBasicMaterial).color.set(hovered ? SCENE_COLORS.frameHover : SCENE_COLORS.frame);
  }, [line, hovered]);
  return <primitive object={line} raycast={() => null} />;
}
