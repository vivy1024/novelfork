/**
 * 离线地球底图数据（Phase B）。
 *
 * 零外部依赖、纯离线、浏览器与 Node/Bun 通用：
 * - Equirectangular（Plate Carrée）投影与反投影，适配默认 2000×1000 世界画布；
 * - 真实球面 Haversine 大圆测距（km）；
 * - 轻量化无自交七大洲及主要岛屿经纬度多边形（[lng, lat]），东亚/中国轮廓清晰；
 * - 长江/黄河参考水系折线；
 * - 约 90 个中文网文高频中国与全球城市坐标库，支持古今别名匹配（长安→西安、金陵→南京、汴京→开封等）。
 */

import type { WorldLocationKind } from "./types.js";

// ---------------------------------------------------------------------------
// 投影与测距
// ---------------------------------------------------------------------------

export interface GeoPoint {
  readonly lat: number;
  readonly lng: number;
}

export interface CanvasPoint {
  readonly x: number;
  readonly y: number;
}

/**
 * Equirectangular 投影：lng ∈ [-180, 180] → x ∈ [0, width]；lat ∈ [90, -90] → y ∈ [0, height]。
 */
export function geoToCanvas(geo: GeoPoint, width = 2000, height = 1000): CanvasPoint {
  const x = ((geo.lng + 180) / 360) * width;
  const y = ((90 - geo.lat) / 180) * height;
  return { x, y };
}

/** geoToCanvas 反投影。 */
export function canvasToGeo(pos: CanvasPoint, width = 2000, height = 1000): GeoPoint {
  const lng = Math.max(-180, Math.min(180, (pos.x / width) * 360 - 180));
  const lat = Math.max(-85, Math.min(85, 90 - (pos.y / height) * 180));
  return { lat, lng };
}

export interface GeoBoundsBox {
  readonly west: number;
  readonly south: number;
  readonly east: number;
  readonly north: number;
}

/** 局部地球子图（geoBounds）等距圆柱线性投影：经纬度 → 子图帧像素坐标。 */
export function geoToFrame(
  geo: GeoPoint,
  bounds: GeoBoundsBox,
  frame: { readonly width: number; readonly height: number },
): CanvasPoint {
  const spanLng = Math.max(1e-6, bounds.east - bounds.west);
  const spanLat = Math.max(1e-6, bounds.north - bounds.south);
  const x = ((geo.lng - bounds.west) / spanLng) * frame.width;
  const y = ((bounds.north - geo.lat) / spanLat) * frame.height;
  return { x, y };
}

/** geoToFrame 的精确逆投影：子图帧像素坐标 → 经纬度。 */
export function frameToGeo(
  pos: CanvasPoint,
  bounds: GeoBoundsBox,
  frame: { readonly width: number; readonly height: number },
): GeoPoint {
  const spanLng = Math.max(1e-6, bounds.east - bounds.west);
  const spanLat = Math.max(1e-6, bounds.north - bounds.south);
  const lng = Math.max(-180, Math.min(180, bounds.west + (pos.x / frame.width) * spanLng));
  const lat = Math.max(-85, Math.min(85, bounds.north - (pos.y / frame.height) * spanLat));
  return { lat, lng };
}

const EARTH_RADIUS_KM = 6371;

function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

/** 真实球面大圆距离（Haversine，R = 6371 km），保留 1 位小数。 */
export function haversineKm(a: GeoPoint, b: GeoPoint): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  const km = 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
  return Math.round(km * 10) / 10;
}

// ---------------------------------------------------------------------------
// 七大洲与主要岛屿轻量化轮廓（坐标 [lng, lat]，单向闭合、无自交）
// ---------------------------------------------------------------------------

export interface EarthLandPolygon {
  readonly id: string;
  readonly name: string;
  readonly nameEn: string;
  readonly polygons: readonly (readonly (readonly [number, number])[])[];
}

export const EARTH_CONTINENT_POLYGONS: readonly EarthLandPolygon[] = [
  {
    id: "eurasia",
    name: "欧亚大陆",
    nameEn: "Eurasia",
    polygons: [
      [
        // 伊比利亚西岸 → 欧洲大西洋岸 → 北海 → 斯堪的纳维亚 → 北冰洋 → 楚科奇
        [-9.2, 37.0], [-9.1, 43.0], [-1.8, 43.4], [-4.5, 48.4], [2.0, 51.0],
        [8.5, 54.0], [8.2, 57.0], [10.6, 57.7], [5.2, 60.5], [10.5, 64.5],
        [18.5, 69.5], [28.0, 71.0], [33.0, 69.0], [41.0, 66.5], [44.0, 68.5],
        [60.0, 69.5], [68.0, 72.5], [82.0, 73.5], [104.0, 77.5], [126.0, 73.0],
        [152.0, 71.0], [178.0, 66.0], [172.0, 63.0],
        // 堪察加 → 鄂霍次克 → 俄远东 → 朝鲜半岛 → 渤海 → 山东 → 长江口 → 华南沿海
        [162.0, 59.5], [160.0, 52.0], [156.0, 51.0], [155.5, 57.5], [142.0, 59.0],
        [141.0, 53.0], [135.5, 44.5], [130.5, 42.3], [129.3, 35.2], [126.2, 34.8],
        [124.4, 39.8], [121.3, 39.0], [121.2, 40.7], [118.0, 39.0], [119.5, 37.5],
        [122.5, 37.2], [120.2, 35.8], [120.5, 34.0], [121.9, 31.2], [121.5, 29.8],
        [120.8, 27.5], [119.5, 25.5], [117.5, 23.6], [114.2, 22.3], [110.5, 20.5],
        [108.3, 21.5], [106.0, 18.0],
        // 中南半岛 → 马来半岛 → 缅甸 → 孟加拉湾 → 印度 → 阿拉伯半岛 → 地中海 → 伊比利亚闭合
        [109.2, 12.8], [105.0, 8.8], [100.5, 13.5], [100.2, 7.0], [103.8, 1.4],
        [100.2, 5.5], [98.3, 9.5], [97.4, 16.2], [94.3, 16.0], [92.2, 21.5],
        [88.5, 22.0], [85.5, 19.5], [80.3, 13.0], [77.5, 8.1], [74.5, 14.5],
        [72.6, 21.0], [67.0, 25.0], [56.5, 26.8], [50.0, 29.8], [51.5, 25.5],
        [56.3, 25.8], [59.8, 22.5], [53.0, 16.5], [44.0, 12.8], [41.0, 18.0],
        [35.0, 29.0], [32.5, 31.2], [35.5, 33.5], [36.0, 36.8], [27.0, 37.0],
        [26.2, 40.5], [29.0, 41.2], [41.5, 41.5], [38.0, 45.0], [31.0, 46.5],
        [27.8, 42.5], [23.8, 38.0], [20.0, 40.5], [13.5, 45.5], [12.5, 44.0],
        [18.2, 40.3], [15.8, 38.0], [12.0, 42.0], [9.0, 44.3], [5.0, 43.3],
        [0.5, 40.5], [-5.4, 36.0],
      ],
    ],
  },
  {
    id: "east-asia-islands",
    name: "东亚与东南亚群岛",
    nameEn: "East & SE Asia Islands",
    polygons: [
      // 日本本州/九州/四国简化轮廓
      [[130.5, 31.3], [131.5, 33.8], [135.5, 34.5], [139.8, 35.3], [141.5, 38.5], [141.0, 41.2], [139.5, 40.0], [136.5, 37.0], [131.0, 34.2]],
      // 北海道
      [[140.2, 42.0], [145.3, 43.2], [144.0, 44.5], [141.6, 45.4], [140.5, 43.5]],
      // 台湾岛
      [[120.2, 22.5], [121.0, 22.0], [121.9, 25.0], [121.4, 25.2], [120.1, 23.4]],
      // 海南岛
      [[108.7, 18.8], [110.2, 18.2], [111.0, 19.8], [110.2, 20.1], [109.1, 19.6]],
      // 菲律宾吕宋+棉兰老简化
      [[120.0, 14.5], [122.5, 13.5], [122.4, 18.3], [120.5, 18.5]],
      [[122.0, 7.0], [126.3, 6.8], [126.0, 9.8], [123.5, 8.8]],
      // 苏门答腊
      [[95.3, 5.5], [105.5, -5.8], [103.5, -5.9], [97.0, 2.0]],
      // 爪哇
      [[105.5, -6.2], [114.4, -7.8], [114.2, -8.7], [106.0, -7.2]],
      // 婆罗洲
      [[109.0, 1.5], [117.5, 6.8], [119.0, 1.0], [115.5, -3.8], [110.0, -3.0]],
      // 斯里兰卡
      [[79.8, 9.5], [81.8, 7.2], [80.5, 5.9], [79.7, 7.5]],
    ],
  },
  {
    id: "europe-islands",
    name: "不列颠与冰岛",
    nameEn: "British Isles & Iceland",
    polygons: [
      // 大不列颠岛
      [[-5.5, 50.1], [1.4, 51.3], [1.7, 52.8], [-1.5, 55.5], [-3.0, 58.6], [-5.8, 57.5], [-4.8, 54.0], [-5.2, 51.8]],
      // 爱尔兰
      [[-10.2, 51.8], [-6.2, 52.2], [-5.6, 54.8], [-8.5, 55.2], [-10.0, 53.5]],
      // 冰岛
      [[-24.0, 64.0], [-14.0, 64.5], [-14.5, 66.4], [-22.5, 66.2]],
    ],
  },
  {
    id: "africa",
    name: "非洲",
    nameEn: "Africa",
    polygons: [
      [
        [-6.0, 35.8], [10.5, 37.0], [15.5, 32.5], [25.0, 31.8], [32.5, 31.2],
        [35.0, 25.0], [43.0, 12.5], [51.2, 11.8], [46.0, 3.0], [40.5, -5.0],
        [40.2, -15.0], [35.0, -24.5], [28.0, -33.0], [18.4, -34.4], [14.5, -23.0],
        [12.0, -12.0], [9.5, -1.0], [9.0, 4.0], [2.5, 6.3], [-7.5, 4.5],
        [-17.4, 14.7], [-16.0, 21.5], [-10.0, 30.0],
      ],
      // 马达加斯加
      [[44.2, -25.2], [47.2, -25.0], [50.2, -15.2], [49.3, -12.0], [46.0, -16.0], [43.5, -22.0]],
    ],
  },
  {
    id: "north-america",
    name: "北美洲",
    nameEn: "North America",
    polygons: [
      [
        [-166.0, 60.0], [-164.0, 66.5], [-156.0, 71.2], [-136.0, 69.5], [-115.0, 69.0],
        [-94.0, 69.5], [-82.0, 63.0], [-78.0, 54.0], [-64.0, 60.5], [-55.5, 52.0],
        [-60.0, 46.0], [-67.0, 45.0], [-70.5, 41.5], [-75.5, 35.5], [-80.2, 25.2],
        [-82.5, 29.5], [-90.0, 29.2], [-97.2, 26.0], [-96.0, 19.2], [-87.0, 21.3],
        [-83.5, 15.0], [-78.0, 8.2], [-84.0, 9.5], [-93.0, 15.0], [-105.5, 20.5],
        [-110.0, 24.0], [-117.2, 32.5], [-124.5, 40.5], [-124.5, 48.5], [-135.0, 57.0],
        [-152.0, 59.5], [-162.0, 55.0],
      ],
      // 格陵兰
      [[-51.0, 60.0], [-42.0, 60.5], [-22.0, 70.0], [-18.0, 81.0], [-46.0, 83.0], [-68.0, 76.5], [-54.0, 68.0]],
      // 古巴
      [[-84.8, 22.0], [-74.2, 20.2], [-75.0, 21.2], [-84.0, 22.8]],
    ],
  },
  {
    id: "south-america",
    name: "南美洲",
    nameEn: "South America",
    polygons: [
      [
        [-78.0, 8.5], [-71.5, 11.5], [-61.0, 10.0], [-51.0, 2.0], [-41.0, -3.0],
        [-34.8, -7.5], [-38.5, -13.0], [-41.0, -22.5], [-48.5, -26.0], [-53.5, -34.0],
        [-62.0, -39.0], [-66.0, -47.0], [-68.5, -55.0], [-74.0, -53.0], [-73.5, -42.0],
        [-71.5, -30.0], [-70.5, -18.5], [-81.2, -5.0], [-79.8, 1.5],
      ],
    ],
  },
  {
    id: "oceania",
    name: "大洋洲",
    nameEn: "Oceania",
    polygons: [
      // 澳大利亚
      [
        [114.0, -22.0], [122.5, -17.5], [131.0, -12.0], [136.5, -12.5], [142.5, -10.8],
        [146.5, -19.0], [153.5, -28.0], [150.0, -37.5], [140.5, -38.0], [135.0, -34.5],
        [124.0, -33.5], [115.0, -34.0], [113.5, -26.0],
      ],
      // 塔斯马尼亚
      [[145.0, -41.0], [148.2, -41.2], [147.0, -43.5], [145.2, -42.8]],
      // 新西兰北岛/南岛
      [[173.0, -35.0], [178.0, -37.8], [175.5, -41.4], [173.8, -39.2]],
      [[172.8, -41.2], [174.0, -41.8], [168.0, -46.6], [166.5, -45.5], [170.5, -43.0]],
      // 新几内亚
      [[131.0, -1.5], [141.0, -2.6], [150.5, -10.2], [143.0, -8.5], [136.0, -4.8]],
    ],
  },
  {
    id: "antarctica",
    name: "南极洲",
    nameEn: "Antarctica",
    polygons: [
      [
        [-180, -76], [-150, -75], [-115, -73], [-80, -72], [-62, -64], [-55, -66],
        [-30, -72], [0, -70], [45, -68], [90, -67], [135, -67], [170, -72],
        [180, -76], [180, -84], [-180, -84],
      ],
    ],
  },
];

/** 中国主要水系参考折线（长江、黄河，[lng, lat]），增强东亚视野辨识度。 */
export const EARTH_REFERENCE_RIVERS: readonly {
  readonly id: string;
  readonly name: string;
  readonly points: readonly (readonly [number, number])[];
}[] = [
  {
    id: "yangtze",
    name: "长江",
    points: [
      [91.1, 33.4], [97.2, 31.8], [99.8, 27.2], [104.6, 28.8], [106.5, 29.6],
      [111.3, 30.7], [114.3, 30.6], [117.0, 30.5], [118.8, 32.1], [121.6, 31.3],
    ],
  },
  {
    id: "yellow-river",
    name: "黄河",
    points: [
      [95.8, 34.9], [102.3, 35.8], [103.8, 36.1], [106.3, 38.5], [109.8, 40.6],
      [111.1, 39.8], [110.3, 34.6], [113.6, 34.9], [117.0, 36.7], [119.1, 37.8],
    ],
  },
];

// ---------------------------------------------------------------------------
// 内置网文高频城市坐标库（约 90 城，含古今别名）
// ---------------------------------------------------------------------------

export interface EarthPresetCity {
  readonly name: string;
  readonly aliases: readonly string[];
  readonly country: string;
  readonly region: string;
  readonly lat: number;
  readonly lng: number;
  readonly kind: WorldLocationKind;
}

export const EARTH_PRESET_CITIES: readonly EarthPresetCity[] = [
  // 中国高频都市 / 历史名城 / 山川地标
  { name: "北京", aliases: ["帝都", "北平", "幽州", "燕京", "京城", "顺天府", "大都", "Beijing"], country: "中国", region: "华北", lat: 39.9042, lng: 116.4074, kind: "capital" },
  { name: "上海", aliases: ["魔都", "沪上", "松江府", "申城", "Shanghai"], country: "中国", region: "华东", lat: 31.2304, lng: 121.4737, kind: "port" },
  { name: "广州", aliases: ["羊城", "穗城", "番禺", "Guangzhou"], country: "中国", region: "华南", lat: 23.1291, lng: 113.2644, kind: "port" },
  { name: "深圳", aliases: ["鹏城", "Shenzhen"], country: "中国", region: "华南", lat: 22.5431, lng: 114.0579, kind: "city" },
  { name: "西安", aliases: ["长安", "镐京", "京兆", "关中", "Xi'an", "Chang'an"], country: "中国", region: "西北", lat: 34.3416, lng: 108.9398, kind: "capital" },
  { name: "洛阳", aliases: ["神都", "东都", "洛邑", "Luoyang"], country: "中国", region: "中原", lat: 34.6197, lng: 112.454, kind: "capital" },
  { name: "南京", aliases: ["金陵", "建康", "建业", "应天府", "石头城", "Nanjing"], country: "中国", region: "华东", lat: 32.0603, lng: 118.7969, kind: "capital" },
  { name: "杭州", aliases: ["临安", "钱塘", "余杭", "Hangzhou"], country: "中国", region: "华东", lat: 30.2741, lng: 120.1551, kind: "city" },
  { name: "苏州", aliases: ["姑苏", "吴郡", "平江府", "Suzhou"], country: "中国", region: "华东", lat: 31.2989, lng: 120.5853, kind: "city" },
  { name: "成都", aliases: ["锦官城", "蓉城", "益州", "蜀都", "Chengdu"], country: "中国", region: "西南", lat: 30.5728, lng: 104.0668, kind: "city" },
  { name: "重庆", aliases: ["山城", "渝州", "巴郡", "Chongqing"], country: "中国", region: "西南", lat: 29.563, lng: 106.5516, kind: "city" },
  { name: "武汉", aliases: ["江城", "江夏", "武昌", "汉口", "Wuhan"], country: "中国", region: "华中", lat: 30.5928, lng: 114.3055, kind: "city" },
  { name: "长沙", aliases: ["星城", "潭州", "Changsha"], country: "中国", region: "华中", lat: 28.2282, lng: 112.9388, kind: "city" },
  { name: "开封", aliases: ["汴京", "汴梁", "东京汴梁", "大梁", "Kaifeng"], country: "中国", region: "中原", lat: 34.7972, lng: 114.3076, kind: "capital" },
  { name: "郑州", aliases: ["商都", "郑县", "Zhengzhou"], country: "中国", region: "中原", lat: 34.7466, lng: 113.6253, kind: "city" },
  { name: "天津", aliases: ["津门", "直沽", "Tianjin"], country: "中国", region: "华北", lat: 39.0842, lng: 117.2009, kind: "port" },
  { name: "济南", aliases: ["泉城", "历下", "Jinan"], country: "中国", region: "华东", lat: 36.6512, lng: 117.1201, kind: "city" },
  { name: "青岛", aliases: ["岛城", "胶澳", "Qingdao"], country: "中国", region: "华东", lat: 36.0671, lng: 120.3826, kind: "port" },
  { name: "沈阳", aliases: ["盛京", "奉天", "沈州", "Shenyang"], country: "中国", region: "东北", lat: 41.8057, lng: 123.4315, kind: "city" },
  { name: "哈尔滨", aliases: ["冰城", "Harbin"], country: "中国", region: "东北", lat: 45.8038, lng: 126.5349, kind: "city" },
  { name: "长春", aliases: ["春城", "Changchun"], country: "中国", region: "东北", lat: 43.8171, lng: 125.3235, kind: "city" },
  { name: "大连", aliases: ["滨城", "旅顺", "Dalian"], country: "中国", region: "东北", lat: 38.914, lng: 121.6147, kind: "port" },
  { name: "太原", aliases: ["并州", "晋阳", "龙城", "Taiyuan"], country: "中国", region: "华北", lat: 37.8706, lng: 112.5489, kind: "city" },
  { name: "合肥", aliases: ["庐州", "合淝", "Hefei"], country: "中国", region: "华东", lat: 31.8206, lng: 117.2272, kind: "city" },
  { name: "福州", aliases: ["榕城", "闽都", "Fuzhou"], country: "中国", region: "华东", lat: 26.0745, lng: 119.2965, kind: "port" },
  { name: "厦门", aliases: ["鹭岛", "Xiamen"], country: "中国", region: "华东", lat: 24.4798, lng: 118.0894, kind: "port" },
  { name: "泉州", aliases: ["刺桐", "鲤城", "Quanzhou"], country: "中国", region: "华东", lat: 24.8741, lng: 118.6757, kind: "port" },
  { name: "南昌", aliases: ["洪都", "豫章", "Nanchang"], country: "中国", region: "华东", lat: 28.682, lng: 115.8579, kind: "city" },
  { name: "扬州", aliases: ["广陵", "维扬", "江都", "Yangzhou"], country: "中国", region: "华东", lat: 32.3942, lng: 119.4129, kind: "city" },
  { name: "昆明", aliases: ["滇池", "昆都", "Kunming"], country: "中国", region: "西南", lat: 25.0389, lng: 102.7183, kind: "city" },
  { name: "大理", aliases: ["南诏", "苍山洱海", "Dali"], country: "中国", region: "西南", lat: 25.6065, lng: 100.2676, kind: "city" },
  { name: "贵阳", aliases: ["筑城", "Guiyang"], country: "中国", region: "西南", lat: 26.647, lng: 106.6302, kind: "city" },
  { name: "南宁", aliases: ["邕城", "Nanning"], country: "中国", region: "华南", lat: 22.817, lng: 108.3665, kind: "city" },
  { name: "桂林", aliases: ["桂州", "漓江", "Guilin"], country: "中国", region: "华南", lat: 25.2736, lng: 110.2902, kind: "landmark" },
  { name: "海口", aliases: ["琼州", "椰城", "Haikou"], country: "中国", region: "华南", lat: 20.044, lng: 110.1999, kind: "port" },
  { name: "拉萨", aliases: ["日光城", "逻些", "Lhasa"], country: "中国", region: "西南", lat: 29.65, lng: 91.1, kind: "city" },
  { name: "乌鲁木齐", aliases: ["迪化", "西域", "Urumqi"], country: "中国", region: "西北", lat: 43.8256, lng: 87.6168, kind: "city" },
  { name: "兰州", aliases: ["金城", "Lanzhou"], country: "中国", region: "西北", lat: 36.0611, lng: 103.8343, kind: "city" },
  { name: "敦煌", aliases: ["沙州", "莫高窟", "玉门关", "Dunhuang"], country: "中国", region: "西北", lat: 40.1421, lng: 94.6619, kind: "landmark" },
  { name: "襄阳", aliases: ["襄樊", "Xiangyang"], country: "中国", region: "华中", lat: 32.0089, lng: 112.1224, kind: "city" },
  { name: "香港", aliases: ["香江", "港岛", "Hong Kong"], country: "中国", region: "华南", lat: 22.3193, lng: 114.1694, kind: "port" },
  { name: "澳门", aliases: ["濠江", "Macau"], country: "中国", region: "华南", lat: 22.1987, lng: 113.5439, kind: "port" },
  { name: "台北", aliases: ["Taipei"], country: "中国", region: "华东", lat: 25.033, lng: 121.5654, kind: "city" },
  { name: "泰山", aliases: ["东岳", "岱宗", "Taishan"], country: "中国", region: "华东", lat: 36.256, lng: 117.101, kind: "landmark" },
  { name: "华山", aliases: ["西岳", "Huashan"], country: "中国", region: "西北", lat: 34.489, lng: 110.088, kind: "sect" },
  { name: "武当山", aliases: ["太和山", "武当", "Wudang"], country: "中国", region: "华中", lat: 32.4, lng: 111.0, kind: "sect" },
  { name: "嵩山", aliases: ["中岳", "少林", "Songshan"], country: "中国", region: "中原", lat: 34.483, lng: 113.033, kind: "sect" },
  { name: "昆仑山", aliases: ["昆仑", "万山之祖", "Kunlun"], country: "中国", region: "西北", lat: 36.0, lng: 84.0, kind: "dungeon" },
  // 亚洲其他高频城市
  { name: "东京", aliases: ["江户", "Tokyo"], country: "日本", region: "东亚", lat: 35.6762, lng: 139.6503, kind: "capital" },
  { name: "京都", aliases: ["平安京", "Kyoto"], country: "日本", region: "东亚", lat: 35.0116, lng: 135.7681, kind: "city" },
  { name: "大阪", aliases: ["浪速", "Osaka"], country: "日本", region: "东亚", lat: 34.6937, lng: 135.5023, kind: "port" },
  { name: "首尔", aliases: ["汉城", "汉阳", "Seoul"], country: "韩国", region: "东亚", lat: 37.5665, lng: 126.978, kind: "capital" },
  { name: "新加坡", aliases: ["狮城", "星洲", "Singapore"], country: "新加坡", region: "东南亚", lat: 1.3521, lng: 103.8198, kind: "port" },
  { name: "曼谷", aliases: ["天使之城", "Bangkok"], country: "泰国", region: "东南亚", lat: 13.7563, lng: 100.5018, kind: "capital" },
  { name: "吉隆坡", aliases: ["Kuala Lumpur"], country: "马来西亚", region: "东南亚", lat: 3.139, lng: 101.6869, kind: "capital" },
  { name: "马尼拉", aliases: ["Manila"], country: "菲律宾", region: "东南亚", lat: 14.5995, lng: 120.9842, kind: "port" },
  { name: "雅加达", aliases: ["巴达维亚", "Jakarta"], country: "印度尼西亚", region: "东南亚", lat: -6.2088, lng: 106.8456, kind: "port" },
  { name: "河内", aliases: ["升龙", "Hanoi"], country: "越南", region: "东南亚", lat: 21.0285, lng: 105.8542, kind: "capital" },
  { name: "新德里", aliases: ["德里", "New Delhi", "Delhi"], country: "印度", region: "南亚", lat: 28.6139, lng: 77.209, kind: "capital" },
  { name: "孟买", aliases: ["Mumbai"], country: "印度", region: "南亚", lat: 19.076, lng: 72.8777, kind: "port" },
  { name: "迪拜", aliases: ["Dubai"], country: "阿联酋", region: "中东", lat: 25.2048, lng: 55.2708, kind: "port" },
  { name: "耶路撒冷", aliases: ["圣城", "Jerusalem"], country: "中东", region: "中东", lat: 31.7683, lng: 35.2137, kind: "landmark" },
  { name: "伊斯坦布尔", aliases: ["君士坦丁堡", "拜占庭", "Istanbul"], country: "土耳其", region: "欧亚交界", lat: 41.0082, lng: 28.9784, kind: "port" },
  // 欧洲
  { name: "伦敦", aliases: ["雾都", "London"], country: "英国", region: "欧洲", lat: 51.5074, lng: -0.1278, kind: "capital" },
  { name: "巴黎", aliases: ["花都", "Paris"], country: "法国", region: "欧洲", lat: 48.8566, lng: 2.3522, kind: "capital" },
  { name: "柏林", aliases: ["Berlin"], country: "德国", region: "欧洲", lat: 52.52, lng: 13.405, kind: "capital" },
  { name: "罗马", aliases: ["永恒之城", "Rome"], country: "意大利", region: "欧洲", lat: 41.9028, lng: 12.4964, kind: "capital" },
  { name: "威尼斯", aliases: ["水城", "Venice"], country: "意大利", region: "欧洲", lat: 45.4408, lng: 12.3155, kind: "port" },
  { name: "马德里", aliases: ["Madrid"], country: "西班牙", region: "欧洲", lat: 40.4168, lng: -3.7038, kind: "capital" },
  { name: "阿姆斯特丹", aliases: ["Amsterdam"], country: "荷兰", region: "欧洲", lat: 52.3676, lng: 4.9041, kind: "port" },
  { name: "苏黎世", aliases: ["Zurich"], country: "瑞士", region: "欧洲", lat: 47.3769, lng: 8.5417, kind: "city" },
  { name: "维也纳", aliases: ["Vienna"], country: "奥地利", region: "欧洲", lat: 48.2082, lng: 16.3738, kind: "capital" },
  { name: "雅典", aliases: ["Athens"], country: "希腊", region: "欧洲", lat: 37.9838, lng: 23.7275, kind: "capital" },
  { name: "莫斯科", aliases: ["Moscow"], country: "俄罗斯", region: "欧洲", lat: 55.7558, lng: 37.6173, kind: "capital" },
  { name: "圣彼得堡", aliases: ["列宁格勒", "Saint Petersburg"], country: "俄罗斯", region: "欧洲", lat: 59.9311, lng: 30.3609, kind: "port" },
  // 非洲
  { name: "开罗", aliases: ["Cairo"], country: "埃及", region: "北非", lat: 30.0444, lng: 31.2357, kind: "capital" },
  { name: "内罗毕", aliases: ["Nairobi"], country: "肯尼亚", region: "东非", lat: -1.2921, lng: 36.8219, kind: "capital" },
  { name: "约翰内斯堡", aliases: ["约堡", "Johannesburg"], country: "南非", region: "南非", lat: -26.2041, lng: 28.0473, kind: "city" },
  { name: "开普敦", aliases: ["好望角", "Cape Town"], country: "南非", region: "南非", lat: -33.9249, lng: 18.4241, kind: "port" },
  // 美洲
  { name: "纽约", aliases: ["大苹果", "New York", "NYC"], country: "美国", region: "北美", lat: 40.7128, lng: -74.006, kind: "port" },
  { name: "洛杉矶", aliases: ["洛城", "好莱坞", "Los Angeles", "LA"], country: "美国", region: "北美", lat: 34.0522, lng: -118.2437, kind: "port" },
  { name: "旧金山", aliases: ["三藩市", "硅谷", "San Francisco"], country: "美国", region: "北美", lat: 37.7749, lng: -122.4194, kind: "port" },
  { name: "芝加哥", aliases: ["风城", "Chicago"], country: "美国", region: "北美", lat: 41.8781, lng: -87.6298, kind: "city" },
  { name: "华盛顿", aliases: ["华府", "Washington"], country: "美国", region: "北美", lat: 38.9072, lng: -77.0369, kind: "capital" },
  { name: "多伦多", aliases: ["Toronto"], country: "加拿大", region: "北美", lat: 43.6532, lng: -79.3832, kind: "city" },
  { name: "温哥华", aliases: ["Vancouver"], country: "加拿大", region: "北美", lat: 49.2827, lng: -123.1207, kind: "port" },
  { name: "墨西哥城", aliases: ["Mexico City"], country: "墨西哥", region: "北美", lat: 19.4326, lng: -99.1332, kind: "capital" },
  { name: "圣保罗", aliases: ["Sao Paulo"], country: "巴西", region: "南美", lat: -23.5505, lng: -46.6333, kind: "city" },
  { name: "里约热内卢", aliases: ["里约", "Rio de Janeiro"], country: "巴西", region: "南美", lat: -22.9068, lng: -43.1729, kind: "port" },
  { name: "布宜诺斯艾利斯", aliases: ["Buenos Aires"], country: "阿根廷", region: "南美", lat: -34.6037, lng: -58.3816, kind: "port" },
  // 大洋洲
  { name: "悉尼", aliases: ["雪梨", "Sydney"], country: "澳大利亚", region: "大洋洲", lat: -33.8688, lng: 151.2093, kind: "port" },
  { name: "墨尔本", aliases: ["Melbourne"], country: "澳大利亚", region: "大洋洲", lat: -37.8136, lng: 144.9631, kind: "city" },
  { name: "奥克兰", aliases: ["Auckland"], country: "新西兰", region: "大洋洲", lat: -36.8509, lng: 174.7645, kind: "port" },
];

function normalizeCityKey(value: string): string {
  return value.trim().toLowerCase().replace(/(?:市|省|县|城|区|府)$/u, "");
}

/** 按精确名优先、其次别名查找地球预设城市（如「长安」→西安、「金陵」→南京、「东京」→日本东京）。 */
export function findEarthCityByName(name: string): EarthPresetCity | undefined {
  const raw = name.trim().toLowerCase();
  if (!raw) return undefined;
  const norm = normalizeCityKey(name);
  // 1. 精确规范名优先，避免被其他城市的古名别名抢先匹配
  for (const city of EARTH_PRESET_CITIES) {
    if (city.name.toLowerCase() === raw || normalizeCityKey(city.name) === norm) return city;
  }
  // 2. 别名匹配
  for (const city of EARTH_PRESET_CITIES) {
    for (const alias of city.aliases) {
      if (alias.toLowerCase() === raw || normalizeCityKey(alias) === norm) return city;
    }
  }
  return undefined;
}

/** 模糊搜索内置城市库（支持中文、古名别名、国家、区域、英文名）。 */
export function searchEarthCities(query: string, limit = 12): readonly EarthPresetCity[] {
  const q = query.trim().toLowerCase();
  if (!q) return EARTH_PRESET_CITIES.slice(0, limit);
  const scored: Array<{ city: EarthPresetCity; score: number }> = [];
  for (const city of EARTH_PRESET_CITIES) {
    const nameLower = city.name.toLowerCase();
    const aliasHit = city.aliases.find((alias) => alias.toLowerCase() === q);
    const aliasPart = city.aliases.find((alias) => alias.toLowerCase().includes(q));
    if (nameLower === q || aliasHit) {
      scored.push({ city, score: 100 });
    } else if (nameLower.startsWith(q)) {
      scored.push({ city, score: 85 });
    } else if (nameLower.includes(q) || aliasPart) {
      scored.push({ city, score: 70 });
    } else if (city.country.toLowerCase().includes(q) || city.region.toLowerCase().includes(q)) {
      scored.push({ city, score: 40 });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.city.name.localeCompare(b.city.name));
  return scored.slice(0, limit).map((item) => item.city);
}
