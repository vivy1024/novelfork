/**
 * 离线真实地球矢量引擎（Natural Earth 1:50m via `world-atlas` + `topojson-client` + `d3-geo`）。
 *
 * - 使用 Natural Earth 1:50m 官方高精度拓扑数据（~739 KB，完整海岸线、241 个国家/地区边界、真实岛屿群）；
 * - 使用 d3-geo `geoEquirectangular` 标准投影（与 `geoToCanvas`/`canvasToGeo` 严格同源，误差 < 1e-6）
 *   以及 `geoGraticule10` 标准经纬网格，既兼容既有像素坐标与 Haversine 球面测距，又支持完整 SVG/Canvas 渲染；
 * - 延迟解码缓存（仅首用时解析一次 TopoJSON，零启动负担）。
 */

import { geoEquirectangular, geoGraticule10, geoPath } from "d3-geo";
import { feature, mesh } from "topojson-client";
import countries110mRaw from "world-atlas/countries-110m.json";
import countries50mRaw from "world-atlas/countries-50m.json";

export type EarthAtlasResolution = "110m" | "50m";

export interface EarthAtlasLayers {
  readonly width: number;
  readonly height: number;
  readonly landPathD: string;
  readonly countriesMeshD: string;
  readonly graticuleD: string;
  readonly countryPaths: readonly {
    readonly id: string;
    readonly name: string;
    readonly d: string;
  }[];
  /** 兼容 Canvas 直接绘制（用于 2x 高清 PNG 导出）。 */
  readonly drawToCanvas: (
    ctx: CanvasRenderingContext2D,
    colors: {
      readonly oceanBg: string;
      readonly oceanRadial: string;
      readonly graticuleStroke: string;
      readonly landFill: string;
      readonly landStroke: string;
      readonly borderStroke: string;
      readonly coastGlow: string;
      readonly riverStroke: string;
    },
    rivers: readonly (readonly (readonly [number, number])[])[],
  ) => void;
}

interface CountryProps {
  readonly name?: string;
}

type TopoInput = Parameters<typeof feature>[0];
type TopoObject = Parameters<typeof feature>[1];
type MeshObject = Parameters<typeof mesh>[1];

interface WorldAtlasShape {
  readonly objects: {
    readonly countries: TopoObject & MeshObject;
    readonly land: TopoObject;
  };
}

const atlasTopologyByRes: Record<EarthAtlasResolution, TopoInput & WorldAtlasShape> = {
  "110m": countries110mRaw as unknown as TopoInput & WorldAtlasShape,
  "50m": countries50mRaw as unknown as TopoInput & WorldAtlasShape,
};

const decodedByRes = new Map<
  EarthAtlasResolution,
  {
    land: ReturnType<typeof feature>;
    countries: ReturnType<typeof feature>;
    borders: ReturnType<typeof mesh>;
  }
>();
const cachedLayersByKey = new Map<string, EarthAtlasLayers>();

function ensureDecoded(resolution: EarthAtlasResolution) {
  const existing = decodedByRes.get(resolution);
  if (existing) return existing;
  const topology = atlasTopologyByRes[resolution];
  const decoded = {
    land: feature(topology, topology.objects.land),
    countries: feature(topology, topology.objects.countries),
    // 仅提取陆地相邻国界线（不含海岸线），避免国界与海岸线叠画发粗
    borders: mesh(topology, topology.objects.countries, (a, b) => a !== b),
  };
  decodedByRes.set(resolution, decoded);
  return decoded;
}

/**
 * 创建与 `geoToCanvas(geo, width, height)` 完全等价的 d3-geo 投影：
 * `x = ((lng + 180) / 360) * width`, `y = ((90 - lat) / 180) * height`。
 */
export function createEarthProjection(width = 2000, height = 1000) {
  return geoEquirectangular()
    .scale(width / (2 * Math.PI))
    .translate([width / 2, height / 2])
    .precision(0.25);
}

/**
 * 获取指定世界坐标系尺寸与分辨率（110m 远景 / 50m 近景）下的 Natural Earth 矢量路径与 Canvas 绘制器（内置按分辨率独立缓存）。
 */
export function getEarthAtlasLayers(
  width = 2000,
  height = 1000,
  resolution: EarthAtlasResolution = "50m",
): EarthAtlasLayers {
  const key = `${resolution}:${width}x${height}`;
  const existing = cachedLayersByKey.get(key);
  if (existing) return existing;

  const { land, countries, borders } = ensureDecoded(resolution);
  const projection = createEarthProjection(width, height);
  const pathGen = geoPath(projection);

  const landPathD = pathGen(land) ?? "";
  const countriesMeshD = pathGen(borders) ?? "";
  const graticuleD = pathGen(geoGraticule10()) ?? "";

  const countryFeatures = "features" in countries ? countries.features : [];
  const countryPaths = countryFeatures
    .map((f, idx) => {
      const d = pathGen(f) ?? "";
      const props = (f.properties ?? {}) as CountryProps;
      return {
        id: String(f.id ?? idx),
        name: props.name ?? "",
        d,
      };
    })
    .filter((item) => item.d.length > 0);

  const drawToCanvas: EarthAtlasLayers["drawToCanvas"] = (ctx, colors, rivers) => {
    // 1. 海洋底色 + 柔和球面晕影
    ctx.save();
    ctx.fillStyle = colors.oceanBg;
    ctx.fillRect(0, 0, width, height);
    const oceanGrad = ctx.createRadialGradient(
      width * 0.5,
      height * 0.45,
      width * 0.08,
      width * 0.5,
      height * 0.5,
      width * 0.65,
    );
    oceanGrad.addColorStop(0, colors.oceanRadial);
    oceanGrad.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = oceanGrad;
    ctx.fillRect(0, 0, width, height);

    const canvasPath = geoPath(projection, ctx);

    // 2. 经纬网格
    ctx.beginPath();
    canvasPath(geoGraticule10());
    ctx.strokeStyle = colors.graticuleStroke;
    ctx.lineWidth = 0.85;
    ctx.stroke();

    // 3. 近海浅滩外光晕（两层，模拟 Azgaar 海岸浅海带）
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.beginPath();
    canvasPath(land);
    ctx.strokeStyle = colors.coastGlow;
    ctx.lineWidth = 10;
    ctx.stroke();
    ctx.lineWidth = 4;
    ctx.stroke();

    // 4. 真实高精度陆地填充 + 海岸描边
    ctx.beginPath();
    canvasPath(land);
    ctx.fillStyle = colors.landFill;
    ctx.fill();
    ctx.strokeStyle = colors.landStroke;
    ctx.lineWidth = 1.15;
    ctx.stroke();

    // 5. 177+ 国际陆地国界线
    ctx.beginPath();
    canvasPath(borders);
    ctx.strokeStyle = colors.borderStroke;
    ctx.lineWidth = 0.7;
    ctx.stroke();

    // 6. 主要参考水系（长江、黄河等，二次贝塞尔平滑避免折线感）
    if (rivers.length > 0) {
      ctx.save();
      ctx.strokeStyle = colors.riverStroke;
      ctx.lineWidth = 1.25;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.globalAlpha = 0.65;
      for (const river of rivers) {
        const pts = river
          .map(([lng, lat]) => projection([lng, lat]))
          .filter((p): p is [number, number] => p !== null);
        if (pts.length < 2) continue;
        ctx.beginPath();
        ctx.moveTo(pts[0]![0], pts[0]![1]);
        for (let i = 1; i < pts.length - 1; i += 1) {
          const mx = (pts[i]![0] + pts[i + 1]![0]) / 2;
          const my = (pts[i]![1] + pts[i + 1]![1]) / 2;
          ctx.quadraticCurveTo(pts[i]![0], pts[i]![1], mx, my);
        }
        const last = pts[pts.length - 1]!;
        ctx.lineTo(last[0], last[1]);
        ctx.stroke();
      }
      ctx.restore();
    }
    ctx.restore();
  };

  const result: EarthAtlasLayers = {
    width,
    height,
    landPathD,
    countriesMeshD,
    graticuleD,
    countryPaths,
    drawToCanvas,
  };
  cachedLayersByKey.set(key, result);
  return result;
}
