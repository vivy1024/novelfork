/**
 * B1 世界地图原型隔离演示数据集与内存沙盒引擎 —— 《沪上 2077：潮汐信使》。
 *
 * 边界声明：
 * 1. 本模块仅服务于独立开发验收页 `atlas-lab.html`（固定 bookId = "demo-shanghai-2077"），不接入正式导航；
 * 2. 所有地点、跨城路线、章节片段与认知信念均为显式标注的隔离样书演示数据，绝不冒充真实作品记忆库，也不写入任何磁盘或 Runtime 数据库；
 * 3. 投影、寻路、连续性校验与试演白名单契约 100% 严格对齐正式 `engine/world-map` Schema，驱动真实产品组件与 Phaser / MapLibre 渲染。
 */

import type { RehearsalChoice, RehearsalRequest, RehearsalScene } from "../../../engine/world-map/rehearsal-contract";
import { detectSpatialContinuityIssues, findShortestPath } from "../../../engine/world-map/spatial-query";
import type { WorldBeliefView } from "../../../engine/world-map/world-beliefs";
import {
  createClientEmptyWorldMap,
  type DisclosureResolution,
  type MapExplorationState,
  type ProjectedActiveVoyage,
  type ProjectedCharacterLocation,
  type ProjectedMapGroup,
  type WorldAtlasDocument,
  type WorldMapHistoryEntry,
  type WorldProjectionResult,
  type WorldRouteEdge,
} from "./world-map-client-types";

export const DEMO_SHANGHAI_BOOK_ID = "demo-shanghai-2077";
export const DEMO_SHANGHAI_BOOK_TITLE = "《沪上 2077：潮汐信使》（隔离演示样书）";
export const DEMO_SHANGHAI_BADGE_TEXT = "演示样书数据 · 内存沙盒（非真实记忆库）";

export interface DemoChapterManuscript {
  readonly chapterNumber: number;
  readonly title: string;
  readonly storyTimeLabel: string;
  readonly summary: string;
  readonly paragraphs: readonly string[];
}

export const SHANGHAI_2077_DEMO_CHAPTERS: readonly DemoChapterManuscript[] = [
  {
    chapterNumber: 1,
    title: "算力飞地夜班车",
    storyTimeLabel: "2077-08-14 21:10",
    summary: "陆沉携带离线冷储密钥离开苏州算力飞地，登上东进上海的末班低空磁浮列车。",
    paragraphs: [
      "淀山湖方向的水汽贴着导流翼掠过，苏州算力飞地的冷却塔群在雨夜里吐出淡青色白雾。",
      "陆沉把封死射频的冷储匣扣进风衣内袋，刷过三号检票闸，登上了开往虹桥磁浮总站的货运混编夜班车。",
      "车厢电子屏滚动着东海防潮委员会的例行通告：八月大潮叠加热带气旋“白鲸”，黄浦江口各级防潮闸进入二级戒备。",
    ],
  },
  {
    chapterNumber: 2,
    title: "虹桥高架分水岭",
    storyTimeLabel: "2077-08-14 22:35",
    summary: "列车抵达虹桥磁浮总站，陆沉确认内环延安导流槽与南翼沪金线时刻表；林栖在外滩防潮闸值守。",
    paragraphs: [
      "二十二点三十五分，磁浮列车滑入虹桥磁浮总站七层高架月台，制动涡流在湿冷空气里发出低沉蜂鸣。",
      "站厅巨幅航路图上，往东经延安高架导流槽直抵外滩三号防潮闸，往南则是通往金山与跨海旧桥的货运联络线。",
      "同一时刻，外滩三号防潮闸顶层观测室里，水文官林栖正盯着黄浦江口骤然抬升的涌浪读数。",
    ],
  },
  {
    chapterNumber: 3,
    title: "七号桥墩坠海",
    storyTimeLabel: "2077-08-15 02:20",
    summary: "【客观正史 / 读者过场】台风提前转向杭州湾，金山—乍浦跨海旧桥七号桥墩坍塌封闭；陆沉在地下屏蔽层未获知此变故。",
    paragraphs: [
      "凌晨两点二十分，“白鲸”眼壁正面撞上杭州湾北岸，十米高的风暴潮拍碎了金山—乍浦跨海旧桥老化的防撞围堰。",
      "伴随着沉闷的金属撕裂声，跨海旧桥七号桥墩连同百米钢箱梁整体坠入浊浪，南翼跨海陆路自此彻底断绝。",
      "此时陆沉正潜入虹桥地下三层电磁屏蔽库交接备用电源，错过了市政应急频段播发的断桥封路通告。",
    ],
  },
  {
    chapterNumber: 4,
    title: "三天前的加密信",
    storyTimeLabel: "2077-08-15 06:00",
    summary: "【角色误信核心章】陆沉重返虹桥站台拆开延迟送达的旧信，误信跨海旧桥西侧检修道仍可通行，准备南下抢渡。",
    paragraphs: [
      "清晨六点，离线信标终于吐出联络人三天前发出的延时加密信：“若黄浦江口封航，可走金山—乍浦跨海旧桥西侧内部检修道直取洋山中继站，闸口留有通行码。”",
      "陆沉合上终端，将跨海旧桥标为今夜南下的首选陆路通道——他并不知道那座桥早在四小时前就已断成两截。",
      "与此同时，撤离队伍在徐家汇气象钟楼旧址留下了求援信标，等待后续标注汇合坐标。",
    ],
  },
  {
    chapterNumber: 5,
    title: "断桥探照灯",
    storyTimeLabel: "2077-08-15 19:45",
    summary: "林栖从崇明生态隔离港截获异常波浪回波并发出存疑警告；陆沉赶抵金山桥头亲眼目睹断桥，彻底纠正误信。",
    paragraphs: [
      "傍晚时分，林栖在崇明生态隔离港校准雷达时发现杭州湾回波断裂，紧急向陆沉发去短波质疑：“旧桥水文读数归零，切勿盲目过桥！”",
      "十九点四十五分，陆沉驾车冲上金山引桥尽头，车头探照灯刺穿雨幕——前方七号桥墩以下空无一物，折断的钢梁在黑潮上方摇晃。",
      "旧信里的检修道早已葬身海底。陆沉踩死刹车，在终端地图上划掉跨海旧桥，调头沿沪金线北返外滩。",
    ],
  },
  {
    chapterNumber: 6,
    title: "东海防波堤夜航",
    storyTimeLabel: "2077-08-16 01:30",
    summary: "陆沉与林栖在外滩三号防潮闸水下廊道会合，改乘巡逻艇沿东海防波堤水路抵达洋山深水轨道锚点。",
    paragraphs: [
      "午夜过后，陆沉穿过外滩三号防潮闸下层排水廊道，在应急船坞与刚从崇明赶回的林栖顺利会合。",
      "两人避开封闭的陆路断桥，驾驶重型水文巡逻艇驶出黄浦江口，贴着东海防波堤货运支线破浪南下。",
      "凌晨一点半，洋山深水轨道锚点的蓝色导引光柱刺破云层，冷储密钥在潮峰退去前完成了离线注入。",
    ],
  },
];

export function buildShanghai2077DemoAtlas(): WorldAtlasDocument {
  const base = createClientEmptyWorldMap();
  return {
    ...base,
    schemaVersion: 2,
    rootMapId: "map-yangtze-2077",
    futureEarthYear: 2077,
    scale: {
      unit: "km",
      pixelsPerUnit: 12,
      travelSpeeds: {
        walk: 4.5,
        ride: 75,
        boat: 38,
        flight: 260,
        ship: 180,
      },
    },
    maps: [
      {
        id: "map-yangtze-2077",
        name: "长三角潮汐大都会圈（2077）",
        scaleTier: "region",
        kind: "picture-2d",
        frame: {
          kind: "2d",
          aspect: 1.65,
          extentKm: { w: 180, h: 110 },
          northUp: true,
        },
        geoRegistration: {
          source: "demo-shanghai-2077@1",
          crs: "WGS84",
          projection: "web-mercator",
          west: 120.25,
          south: 30.35,
          east: 122.35,
          north: 31.85,
        },
        stageIds: ["stage-shanghai-2077"],
        versions: [],
      },
      {
        id: "map-shanghai-core",
        name: "上海内环垂直街区",
        parentMapId: "map-yangtze-2077",
        representsLocationId: "loc-hongqiao",
        scaleTier: "city",
        kind: "sketch-2d",
        frame: {
          kind: "2d",
          aspect: 1.6,
          extentKm: { w: 28, h: 17.5 },
          northUp: true,
        },
        versions: [],
      },
      {
        id: "map-bund-surface",
        name: "外滩三号防潮闸 · 上层甲板",
        parentMapId: "map-yangtze-2077",
        representsLocationId: "loc-bund-lock",
        scaleTier: "site",
        kind: "sketch-2d",
        stack: { order: 0, layerKind: "surface", label: "上层甲板" },
        frame: {
          kind: "2d",
          aspect: 1.5,
          extentKm: { w: 2.4, h: 1.6 },
          northUp: true,
        },
        versions: [],
      },
      {
        id: "map-bund-submerged",
        name: "外滩三号防潮闸 · 水下廊道",
        parentMapId: "map-yangtze-2077",
        representsLocationId: "loc-bund-lock",
        scaleTier: "site",
        kind: "sketch-2d",
        stack: { order: -1, layerKind: "underground", label: "水下廊道" },
        frame: {
          kind: "2d",
          aspect: 1.5,
          extentKm: { w: 2.4, h: 1.6 },
          northUp: true,
        },
        versions: [],
      },
    ],
    archivedMaps: [],
    regions: [],
    factions: [
      {
        id: "fac-tide-authority",
        name: "东海防潮总署",
        color: "var(--chart-1)",
        capitalLocationId: "loc-hongqiao",
        controlledLocationIds: ["loc-hongqiao", "loc-bund-lock", "loc-chongming-ark", "loc-yangshan-relay"],
      },
      {
        id: "fac-enclave",
        name: "太湖算力同盟",
        color: "var(--chart-2)",
        controlledLocationIds: ["loc-suzhou-enclave"],
      },
      {
        id: "fac-free-ferry",
        name: "黄浦夜航互助会",
        color: "var(--chart-4)",
        controlledLocationIds: ["loc-hangzhou-bay-bridge", "loc-bund-dock-gate"],
      },
    ],
    zones: [
      {
        id: "zone-shanghai-wall",
        mapId: "map-yangtze-2077",
        factionId: "fac-tide-authority",
        label: "上海双层防潮圈",
        points: [
          { u: 0.43, v: 0.24 },
          { u: 0.76, v: 0.24 },
          { u: 0.78, v: 0.56 },
          { u: 0.45, v: 0.56 },
        ],
      },
      {
        id: "zone-suzhou-grid",
        mapId: "map-yangtze-2077",
        factionId: "fac-enclave",
        label: "太湖算力冷却带",
        points: [
          { u: 0.08, v: 0.22 },
          { u: 0.31, v: 0.22 },
          { u: 0.31, v: 0.48 },
          { u: 0.08, v: 0.48 },
        ],
      },
    ],
    locations: [
      {
        id: "loc-suzhou-enclave",
        name: "苏州算力飞地",
        kind: "city",
        factionId: "fac-enclave",
        placement: { mapId: "map-yangtze-2077", pos: { u: 0.18, v: 0.34 } },
        legacyGeo: { lat: 31.3, lng: 120.62 },
        summary: "演示数据：环淀山湖水冷超算集群，第1章陆沉携离线密钥由此东进上海。",
      },
      {
        id: "loc-hongqiao",
        name: "虹桥磁浮总站",
        kind: "capital",
        factionId: "fac-tide-authority",
        placement: { mapId: "map-yangtze-2077", pos: { u: 0.49, v: 0.39 } },
        legacyGeo: { lat: 31.19, lng: 121.32 },
        summary: "演示数据：沪苏磁浮、内环导流槽与沪金南翼线的三向跨城枢纽（双击可钻入内环垂直街区）。",
      },
      {
        id: "loc-bund-lock",
        name: "外滩三号防潮闸",
        kind: "landmark",
        factionId: "fac-tide-authority",
        placement: { mapId: "map-yangtze-2077", pos: { u: 0.66, v: 0.36 } },
        legacyGeo: { lat: 31.24, lng: 121.49 },
        summary: "演示数据：黄浦江口巨型双层防潮闸门，含上层观测甲板与水下应急船坞叠层。",
      },
      {
        id: "loc-chongming-ark",
        name: "崇明生态隔离港",
        kind: "landmark",
        factionId: "fac-tide-authority",
        placement: { mapId: "map-yangtze-2077", pos: { u: 0.72, v: 0.17 } },
        legacyGeo: { lat: 31.62, lng: 121.55 },
        summary: "演示数据：长江口北支离岸气象与种子港，第5章前对陆沉处于未披露迷雾状态。",
      },
      {
        id: "loc-hangzhou-bay-bridge",
        name: "金山—乍浦跨海旧桥",
        kind: "port",
        factionId: "fac-free-ferry",
        placement: { mapId: "map-yangtze-2077", pos: { u: 0.44, v: 0.72 } },
        legacyGeo: { lat: 30.72, lng: 121.25 },
        summary: "演示数据：跨杭州湾货运旧桥。第3章七号桥墩已被台风冲毁，第4章陆沉受延时旧信误导误以为检修道仍通。",
      },
      {
        id: "loc-yangshan-relay",
        name: "洋山深水轨道锚点",
        kind: "port",
        factionId: "fac-tide-authority",
        placement: { mapId: "map-yangtze-2077", pos: { u: 0.78, v: 0.83 } },
        legacyGeo: { lat: 30.62, lng: 122.08 },
        summary: "演示数据：东海深水港近地轨道海底光缆锚点，本书跨城押送的终点。",
      },
      {
        id: "loc-jingan-platform",
        name: "静安折叠站台",
        kind: "city",
        parentLocationId: "loc-hongqiao",
        factionId: "fac-tide-authority",
        placement: { mapId: "map-shanghai-core", pos: { u: 0.34, v: 0.44 } },
        summary: "演示数据：上海内环中层货运换乘站台。",
      },
      {
        id: "loc-lujiazui-spire",
        name: "陆家嘴浮空锚塔",
        kind: "landmark",
        parentLocationId: "loc-hongqiao",
        factionId: "fac-tide-authority",
        placement: { mapId: "map-shanghai-core", pos: { u: 0.71, v: 0.42 } },
        summary: "演示数据：浦东气象系留飞艇锚塔。",
      },
      {
        id: "loc-bund-dock-gate",
        name: "水下应急巡逻船坞",
        kind: "port",
        parentLocationId: "loc-bund-lock",
        factionId: "fac-free-ferry",
        placement: { mapId: "map-bund-submerged", pos: { u: 0.55, v: 0.52 } },
        summary: "演示数据：外滩防潮闸水下廊道暗门船坞，第6章由此出航。",
      },
      {
        id: "loc-xujiahui-tower",
        name: "徐家汇气象钟楼（演示待落位）",
        kind: "dungeon",
        factionId: "fac-free-ferry",
        provenance: {
          source: "ai",
          status: "needs-review",
          reason: "第4章演示提取：撤离队伍在徐家汇气象钟楼旧址留下了求援信标。",
        },
        summary: "演示待放置地点：可在「编辑」态一键落位至当前画布并测试撤销。",
      },
    ],
    edges: [
      {
        id: "edge-suzhou-hongqiao",
        fromLocationId: "loc-suzhou-enclave",
        toLocationId: "loc-hongqiao",
        label: "沪苏低空磁浮走廊",
        distance: 84,
        terrain: "road",
        bidirectional: true,
        travelHoursByMode: { ride: 0.65, walk: 18 },
      },
      {
        id: "edge-hongqiao-bund",
        fromLocationId: "loc-hongqiao",
        toLocationId: "loc-bund-lock",
        label: "延安高架导流槽",
        distance: 18,
        terrain: "road",
        bidirectional: true,
        travelHoursByMode: { ride: 0.35, walk: 4 },
      },
      {
        id: "edge-hongqiao-bridge",
        fromLocationId: "loc-hongqiao",
        toLocationId: "loc-hangzhou-bay-bridge",
        label: "沪金南翼联络线",
        distance: 52,
        terrain: "road",
        bidirectional: true,
        travelHoursByMode: { ride: 0.8, walk: 11.5 },
      },
      {
        id: "edge-bridge-yangshan",
        fromLocationId: "loc-hangzhou-bay-bridge",
        toLocationId: "loc-yangshan-relay",
        label: "杭州湾跨海旧桥段",
        distance: 36,
        terrain: "road",
        bidirectional: true,
        travelHoursByMode: { ride: 0.55 },
      },
      {
        id: "edge-bund-chongming",
        fromLocationId: "loc-bund-lock",
        toLocationId: "loc-chongming-ark",
        label: "长江口巡逻航道",
        distance: 46,
        terrain: "sea",
        bidirectional: true,
        travelHoursByMode: { boat: 1.2 },
      },
      {
        id: "edge-bund-yangshan",
        fromLocationId: "loc-bund-lock",
        toLocationId: "loc-yangshan-relay",
        label: "东海防波堤货运支线",
        distance: 68,
        terrain: "sea",
        bidirectional: true,
        travelHoursByMode: { boat: 1.8 },
      },
      {
        id: "edge-jingan-lujiazui",
        fromLocationId: "loc-jingan-platform",
        toLocationId: "loc-lujiazui-spire",
        label: "过江悬浮索道",
        distance: 6.5,
        terrain: "road",
        bidirectional: true,
      },
    ],
    voyages: [
      {
        id: "voy-suzhou-shanghai",
        name: "沪苏末班磁浮押送",
        passengers: ["陆沉"],
        fromLocationId: "loc-suzhou-enclave",
        toLocationId: "loc-hongqiao",
        departChapter: 1,
        arriveChapter: 2,
        legs: [{ mode: "cruise", routeEdgeId: "edge-suzhou-hongqiao" }],
      },
      {
        id: "voy-hongqiao-bridge",
        name: "南翼抢渡（按延时旧信）",
        passengers: ["陆沉"],
        fromLocationId: "loc-hongqiao",
        toLocationId: "loc-hangzhou-bay-bridge",
        departChapter: 4,
        arriveChapter: 5,
        legs: [{ mode: "cruise", routeEdgeId: "edge-hongqiao-bridge" }],
      },
      {
        id: "voy-bund-yangshan",
        name: "东海防波堤夜航",
        passengers: ["陆沉", "林栖"],
        fromLocationId: "loc-bund-lock",
        toLocationId: "loc-yangshan-relay",
        departChapter: 5,
        arriveChapter: 6,
        legs: [{ mode: "cruise", routeEdgeId: "edge-bund-yangshan" }],
      },
    ],
    stages: [
      {
        id: "stage-shanghai-2077",
        name: "沪上潮汐封港夜（演示舞台）",
        status: "confirmed",
        source: "author",
        mapIds: ["map-yangtze-2077", "map-shanghai-core", "map-bund-submerged"],
        role: "main",
        chapterRange: { from: 1, to: 6 },
        factions: [{ factionId: "fac-tide-authority", name: "东海防潮总署", stance: "戒备封航" }],
        resources: ["离线冷储密钥", "外滩水下巡逻艇"],
        rivals: [{ tier: "major", name: "台风“白鲸”风暴潮", grudge: "第3章摧毁跨海旧桥七号桥墩" }],
        coreEvents: ["第3章断桥", "第4章延时信误导", "第5章引桥核实", "第6章防波堤夜航"],
        evidenceChapters: [1, 2, 3, 4, 5, 6],
      },
    ],
    characterPins: [
      { id: "pin-lc-1", characterName: "陆沉", locationId: "loc-suzhou-enclave", chapterNumber: 1, source: "author", note: "携密钥登磁浮夜班车" },
      { id: "pin-lc-2", characterName: "陆沉", locationId: "loc-hongqiao", chapterNumber: 2, source: "author", note: "抵达虹桥高架枢纽" },
      { id: "pin-lc-3", characterName: "陆沉", locationId: "loc-hongqiao", chapterNumber: 3, source: "author", note: "潜入虹桥地下电磁屏蔽层" },
      { id: "pin-lc-4", characterName: "陆沉", locationId: "loc-hongqiao", chapterNumber: 4, source: "author", note: "收到延时旧信，误信跨海旧桥仍通" },
      { id: "pin-lc-5", characterName: "陆沉", locationId: "loc-hangzhou-bay-bridge", chapterNumber: 5, source: "author", note: "亲抵金山引桥目睹七号桥墩坍塌" },
      { id: "pin-lc-6", characterName: "陆沉", locationId: "loc-yangshan-relay", chapterNumber: 6, source: "author", note: "改走水路抵达洋山轨道锚点" },
      { id: "pin-lq-1", characterName: "林栖", locationId: "loc-bund-lock", chapterNumber: 1, source: "author", note: "外滩防潮闸值守" },
      { id: "pin-lq-2", characterName: "林栖", locationId: "loc-bund-lock", chapterNumber: 2, source: "author", note: "监测黄浦江口涌浪抬升" },
      { id: "pin-lq-4", characterName: "林栖", locationId: "loc-chongming-ark", chapterNumber: 4, source: "author", note: "赴崇明生态隔离港校准雷达" },
      { id: "pin-lq-5", characterName: "林栖", locationId: "loc-chongming-ark", chapterNumber: 5, source: "author", note: "发现杭州湾回波断裂并发报存疑" },
      { id: "pin-lq-6", characterName: "林栖", locationId: "loc-yangshan-relay", chapterNumber: 6, source: "author", note: "与陆沉同乘巡逻艇抵洋山" },
    ],
    annotations: {},
  };
}

export interface DemoBeliefComparisonItem {
  readonly id: string;
  readonly perspectiveLabel: "客观正史" | "读者已知" | "陆沉（主角认知）" | "林栖（水文官认知）";
  readonly tone: "objective" | "reader" | "misbelief" | "doubt" | "corrected";
  readonly chapterNumber: number;
  readonly targetName: string;
  readonly statusShort: string;
  readonly summary: string;
  readonly evidenceText: string;
}

/** 返回指定截止章下的三方认知并排对照表（供原型证据栏直接渲染并支持一键跳原句）。 */
export function getShanghai2077BeliefComparison(asOfChapter: number | null | undefined): readonly DemoBeliefComparisonItem[] {
  const ch = asOfChapter ?? 6;
  const items: DemoBeliefComparisonItem[] = [];

  if (ch < 3) {
    items.push({
      id: "cmp-pre-storm",
      perspectiveLabel: "客观正史",
      tone: "objective",
      chapterNumber: Math.max(1, ch),
      targetName: "金山—乍浦跨海旧桥",
      statusShort: "台风登陆前 · 尚可通行",
      summary: "第 1–2 章风暴潮尚未撞击杭州湾，跨海旧桥保持货运警戒通行。",
      evidenceText: "往东经延安高架导流槽直抵外滩三号防潮闸，往南则是通往金山与跨海旧桥的货运联络线。",
    });
    return items;
  }

  items.push({
    id: "cmp-obj-bridge",
    perspectiveLabel: "客观正史",
    tone: "objective",
    chapterNumber: 3,
    targetName: "杭州湾跨海旧桥段",
    statusShort: "已坍塌断路（不可通行）",
    summary: "第 3 章凌晨 02:20 台风“白鲸”冲毁七号桥墩，百米钢箱梁坠海，陆路彻底中断。",
    evidenceText: "伴随着沉闷的金属撕裂声，跨海旧桥七号桥墩连同百米钢箱梁整体坠入浊浪，南翼跨海陆路自此彻底断绝。",
  });

  items.push({
    id: "cmp-reader-bridge",
    perspectiveLabel: "读者已知",
    tone: "reader",
    chapterNumber: 3,
    targetName: "杭州湾跨海旧桥段",
    statusShort: "已知断桥（戏剧反差建立）",
    summary: "读者在第 3 章全知过场中已目睹七号桥墩坍塌，清楚陆沉南下必将受阻。",
    evidenceText: "此时陆沉正潜入虹桥地下三层电磁屏蔽库交接备用电源，错过了市政应急频段播发的断桥封路通告。",
  });

  if (ch === 3) {
    items.push({
      id: "cmp-lc-ch3",
      perspectiveLabel: "陆沉（主角认知）",
      tone: "doubt",
      chapterNumber: 3,
      targetName: "杭州湾跨海旧桥段",
      statusShort: "身处地下屏蔽库 · 未获断桥通报",
      summary: "陆沉在虹桥地下屏蔽层作业，尚未收到断桥广播，也尚未拆阅延时加密信。",
      evidenceText: "此时陆沉正潜入虹桥地下三层电磁屏蔽库交接备用电源，错过了市政应急频段播发的断桥封路通告。",
    });
  } else if (ch === 4) {
    items.push({
      id: "cmp-lc-misbelief",
      perspectiveLabel: "陆沉（主角认知）",
      tone: "misbelief",
      chapterNumber: 4,
      targetName: "杭州湾跨海旧桥段",
      statusShort: "误信：内部检修道仍可通行",
      summary: "第 4 章拆阅三天前发出的延时加密信，误以为跨海旧桥西侧检修道仍可直达洋山。",
      evidenceText: "离线信标终于吐出联络人三天前发出的延时加密信：“若黄浦江口封航，可走金山—乍浦跨海旧桥西侧内部检修道直取洋山中继站，闸口留有通行码。”",
    });
  } else {
    items.push({
      id: "cmp-lc-corrected",
      perspectiveLabel: "陆沉（主角认知）",
      tone: "corrected",
      chapterNumber: 5,
      targetName: "杭州湾跨海旧桥段",
      statusShort: "已纠正：亲眼目睹断桥封闭",
      summary: "第 5 章赶抵金山引桥尽头，探照灯下确认七号桥墩坍塌，划掉旧信路线改走外滩水路。",
      evidenceText: "旧信里的检修道早已葬身海底。陆沉踩死刹车，在终端地图上划掉跨海旧桥，调头沿沪金线北返外滩。",
    });
  }

  if (ch >= 5) {
    items.push({
      id: "cmp-lq-doubt",
      perspectiveLabel: "林栖（水文官认知）",
      tone: "doubt",
      chapterNumber: 5,
      targetName: "杭州湾跨海旧桥段",
      statusShort: ch >= 6 ? "已汇合改走防波堤水路" : "雷达回波存疑 · 警告勿过桥",
      summary: "林栖在崇明生态隔离港发现杭州湾回波归零，短波警告陆沉切勿盲目过桥。",
      evidenceText: "林栖在崇明生态隔离港校准雷达时发现杭州湾回波断裂，紧急向陆沉发去短波质疑：“旧桥水文读数归零，切勿盲目过桥！”",
    });
  }

  return items;
}

function buildBeliefViews(
  asOfChapter: number,
  mode: "author" | "reader" | "pov",
  povCharacter?: string,
): readonly WorldBeliefView[] {
  const all: WorldBeliefView[] = [];

  if (asOfChapter >= 3) {
    all.push({
      eventId: "demo-belief-obj-ch3",
      observer: "objective",
      observerName: "客观正史",
      claim: { routeId: "edge-bridge-yangshan", passable: false },
      chapterNumber: 3,
      source: "narration",
      action: "learn",
      summary: "第3章叙述：杭州湾跨海旧桥段不可通行（七号桥墩坍塌）",
      evidenceText: "伴随着沉闷的金属撕裂声，跨海旧桥七号桥墩连同百米钢箱梁整体坠入浊浪，南翼跨海陆路自此彻底断绝。",
    });
    all.push({
      eventId: "demo-belief-reader-ch3",
      observer: "reader",
      observerName: "读者视角",
      claim: { routeId: "edge-bridge-yangshan", passable: false },
      chapterNumber: 3,
      source: "narration",
      action: "learn",
      summary: "第3章过场旁白：读者已知跨海旧桥坍塌断绝",
      evidenceText: "此时陆沉正潜入虹桥地下三层电磁屏蔽库交接备用电源，错过了市政应急频段播发的断桥封路通告。",
    });
  }

  if (asOfChapter === 4) {
    all.push({
      eventId: "demo-belief-lc-ch4-misbelief",
      observer: { characterId: "char-luchen" },
      observerName: "陆沉",
      claim: { routeId: "edge-bridge-yangshan", passable: true },
      chapterNumber: 4,
      occurredChapter: 1,
      source: "letter",
      action: "misbelief",
      summary: "第4章来信误信：陆沉误以为跨海旧桥西侧检修道仍可通行",
      evidenceText: "离线信标终于吐出联络人三天前发出的延时加密信：“若黄浦江口封航，可走金山—乍浦跨海旧桥西侧内部检修道直取洋山中继站，闸口留有通行码。”",
    });
  } else if (asOfChapter >= 5) {
    all.push({
      eventId: "demo-belief-lc-ch5-correct",
      observer: { characterId: "char-luchen" },
      observerName: "陆沉",
      claim: { routeId: "edge-bridge-yangshan", passable: false },
      chapterNumber: 5,
      source: "witness",
      action: "correct",
      replacesEventId: "demo-belief-lc-ch4-misbelief",
      summary: "第5章亲眼所见纠正：陆沉在金山引桥确认跨海旧桥已坍塌封闭",
      evidenceText: "旧信里的检修道早已葬身海底。陆沉踩死刹车，在终端地图上划掉跨海旧桥，调头沿沪金线北返外滩。",
    });
    all.push({
      eventId: "demo-belief-lq-ch5-doubt",
      observer: { characterId: "char-linqi" },
      observerName: "林栖",
      claim: { routeId: "edge-bridge-yangshan", passable: false },
      chapterNumber: 5,
      source: "inference",
      action: "doubt",
      summary: "第5章雷达推断存疑：林栖发现跨海旧桥回波归零并警告勿过桥",
      evidenceText: "林栖在崇明生态隔离港校准雷达时发现杭州湾回波断裂，紧急向陆沉发去短波质疑：“旧桥水文读数归零，切勿盲目过桥！”",
    });
  }

  if (mode === "author") {
    return all;
  }
  if (mode === "reader") {
    return all
      .filter((b) => b.observer === "reader")
      .map(({ evidenceText: _omit, observerName: _omitName, ...rest }) => rest);
  }
  const targetName = (povCharacter ?? "陆沉").trim();
  return all
    .filter((b) => b.observerName === targetName)
    .map(({ evidenceText: _omit, observerName: _omitName, ...rest }) => rest);
}

function buildDisclosureByLocation(
  doc: WorldAtlasDocument,
  asOfChapter: number,
  mode: "author" | "reader" | "pov",
  povCharacter?: string,
): Record<string, DisclosureResolution> {
  const out: Record<string, DisclosureResolution> = {};
  const pov = (povCharacter ?? "陆沉").trim();
  const res = (state: DisclosureResolution["state"]): DisclosureResolution => ({
    state,
    source: "derived",
    retired: false,
  });

  for (const loc of doc.locations) {
    if (mode === "author") {
      out[loc.id] = res("revealed");
      continue;
    }

    if (loc.id === "loc-xujiahui-tower") {
      out[loc.id] = res(asOfChapter >= 4 ? "rumored" : "hidden");
      continue;
    }

    if (mode === "reader") {
      if (loc.id === "loc-chongming-ark" && asOfChapter < 4) {
        out[loc.id] = res("hidden");
      } else if (loc.id === "loc-yangshan-relay" && asOfChapter < 4) {
        out[loc.id] = res("rumored");
      } else {
        out[loc.id] = res("revealed");
      }
      continue;
    }

    if (pov === "林栖") {
      if (loc.id === "loc-suzhou-enclave") {
        out[loc.id] = res("rumored");
      } else if (loc.id === "loc-hangzhou-bay-bridge" && asOfChapter < 5) {
        out[loc.id] = res("rumored");
      } else if (loc.id === "loc-yangshan-relay" && asOfChapter < 6) {
        out[loc.id] = res("rumored");
      } else {
        out[loc.id] = res("revealed");
      }
    } else {
      if (loc.id === "loc-chongming-ark") {
        out[loc.id] = res(asOfChapter >= 5 ? "rumored" : "hidden");
      } else if (loc.id === "loc-bund-dock-gate" && asOfChapter < 6) {
        out[loc.id] = res("hidden");
      } else if (loc.id === "loc-yangshan-relay") {
        out[loc.id] = res(asOfChapter >= 6 ? "revealed" : asOfChapter >= 4 ? "rumored" : "hidden");
      } else if (loc.id === "loc-hangzhou-bay-bridge" && asOfChapter < 2) {
        out[loc.id] = res("rumored");
      } else {
        out[loc.id] = res("revealed");
      }
    }
  }
  return out;
}

export function computeShanghai2077Projection(
  doc: WorldAtlasDocument,
  options: {
    readonly asOfChapter: number | null;
    readonly perspectiveMode: "author" | "reader" | "pov";
    readonly povCharacter?: string;
  },
): WorldProjectionResult {
  const maxChapter = SHANGHAI_2077_DEMO_CHAPTERS.length;
  const effectiveChapter = options.asOfChapter ?? maxChapter;
  const mode = options.perspectiveMode;
  const povName = mode === "pov" ? (options.povCharacter ?? "陆沉").trim() : undefined;

  const readerDisclosure = buildDisclosureByLocation(doc, effectiveChapter, "reader");
  const povDisclosure = povName ? buildDisclosureByLocation(doc, effectiveChapter, "pov", povName) : undefined;
  const activeDisclosure = mode === "pov" ? povDisclosure! : mode === "reader" ? readerDisclosure : buildDisclosureByLocation(doc, effectiveChapter, "author");

  const isVisible = (locId: string) => mode === "author" || (activeDisclosure[locId]?.state ?? "hidden") !== "hidden";

  const bridgeBlocked = (() => {
    if (effectiveChapter < 3) return false;
    if (mode === "pov" && povName === "陆沉" && (effectiveChapter === 3 || effectiveChapter === 4)) {
      return false;
    }
    return true;
  })();

  const projectedEdges: WorldRouteEdge[] = doc.edges
    .filter((edge) => isVisible(edge.fromLocationId) && isVisible(edge.toLocationId))
    .map((edge) => {
      if (edge.id === "edge-bridge-yangshan" && bridgeBlocked) {
        return {
          ...edge,
          terrain: "blocked",
          blockedReason: "演示数据：第3章台风冲毁七号桥墩，跨海旧桥封闭",
        };
      }
      return edge;
    });

  const projectedLocations = doc.locations.filter((loc) => isVisible(loc.id));
  const projectedMap: WorldAtlasDocument = {
    ...doc,
    locations: projectedLocations,
    edges: projectedEdges,
  };

  const locById = new Map(doc.locations.map((l) => [l.id, l]));
  const pinsUpTo = doc.characterPins.filter(
    (pin) => pin.chapterNumber <= effectiveChapter && (!povName || pin.characterName === povName) && isVisible(pin.locationId),
  );

  const characterTracks: Record<string, ProjectedCharacterLocation[]> = {};
  const latestByChar = new Map<string, ProjectedCharacterLocation>();

  for (const pin of pinsUpTo) {
    const loc = locById.get(pin.locationId);
    if (!loc) continue;
    const point: ProjectedCharacterLocation = {
      characterName: pin.characterName,
      entityId: pin.characterName === "陆沉" ? "char-luchen" : "char-linqi",
      locationId: loc.id,
      locationName: loc.name,
      mapId: loc.placement?.mapId,
      pos: loc.placement?.pos,
      chapterNumber: pin.chapterNumber,
      source: "author",
      evidenceText: pin.note,
    };
    const track = characterTracks[pin.characterName] ?? [];
    track.push(point);
    characterTracks[pin.characterName] = track;
    if (!latestByChar.has(pin.characterName) || latestByChar.get(pin.characterName)!.chapterNumber <= point.chapterNumber) {
      latestByChar.set(pin.characterName, point);
    }
  }

  const activeVoyages: ProjectedActiveVoyage[] = doc.voyages
    .filter((v) => {
      if (povName && !v.passengers.includes(povName)) return false;
      if (!isVisible(v.fromLocationId) || !isVisible(v.toLocationId)) return false;
      return v.departChapter <= effectiveChapter && (v.arriveChapter ?? v.departChapter) >= effectiveChapter;
    })
    .map((v) => {
      const span = Math.max(1, (v.arriveChapter ?? v.departChapter) - v.departChapter);
      const progress = v.departChapter === effectiveChapter ? 0.45 : Math.min(1, (effectiveChapter - v.departChapter) / span);
      return {
        voyageId: v.id,
        name: v.name,
        passengers: v.passengers,
        fromLocationId: v.fromLocationId,
        toLocationId: v.toLocationId,
        departChapter: v.departChapter,
        arriveChapter: v.arriveChapter,
        progress,
      };
    });

  const byMapId: Record<string, ProjectedMapGroup> = {};
  for (const mapNode of doc.maps) {
    const locsOnMap = projectedLocations
      .filter((l) => l.placement?.mapId === mapNode.id)
      .map((l) => ({
        locationId: l.id,
        name: l.name,
        pos: l.placement!.pos,
      }));
    const childMaps = doc.maps
      .filter((child) => child.parentMapId === mapNode.id)
      .map((child) => {
        const repState = child.representsLocationId ? activeDisclosure[child.representsLocationId]?.state : "revealed";
        const exploration: MapExplorationState =
          mode === "author"
            ? "explored"
            : repState === "hidden"
              ? "hidden"
              : "partial";
        return {
          childMapId: child.id,
          name: child.name,
          representsLocationId: child.representsLocationId,
          exploration,
          anchorExtentPresent: Boolean(child.anchorExtent),
        };
      });

    byMapId[mapNode.id] = {
      mapId: mapNode.id,
      parentMapId: mapNode.parentMapId,
      locations: locsOnMap,
      trayCount: mapNode.id === doc.rootMapId ? projectedLocations.filter((l) => !l.placement).length : 0,
      childMaps,
    };
  }

  const timelineTicks = SHANGHAI_2077_DEMO_CHAPTERS
    .filter((ch) => mode === "author" || ch.chapterNumber <= effectiveChapter)
    .map((ch) => ({
      chapterNumber: ch.chapterNumber,
      storyDay: Math.ceil(ch.chapterNumber / 2),
      calendarLabel: ch.storyTimeLabel,
      movementCount: doc.characterPins.filter((p) => p.chapterNumber === ch.chapterNumber).length,
    }));

  const currentBeliefs = buildBeliefViews(effectiveChapter, mode, povName);
  const activeTick = timelineTicks.find((t) => t.chapterNumber === effectiveChapter);

  return {
    map: projectedMap,
    asOfChapter: options.asOfChapter === null ? undefined : effectiveChapter,
    maxChapter: mode === "author" ? maxChapter : effectiveChapter,
    currentStoryDay: activeTick?.storyDay,
    currentCalendarLabel: activeTick?.calendarLabel,
    characterPositions: Array.from(latestByChar.values()),
    characterTracks,
    factionRelations: [],
    timelineTicks,
    continuity: detectSpatialContinuityIssues(projectedMap, { asOfChapter: effectiveChapter }),
    disclosure: {
      reader: readerDisclosure,
      ...(povName && povDisclosure ? { pov: { character: povName, byLocation: povDisclosure } } : {}),
    },
    byMapId,
    activeVoyages,
    continuityContext: {
      chapterStoryDays: { "1": 1, "2": 1, "3": 2, "4": 2, "5": 2, "6": 3 },
      simultaneousChapterPairs: ["2:2"],
      characterFactions: { "陆沉": "fac-enclave", "林栖": "fac-tide-authority" },
    },
    sourcesUsed: {
      jingwei: false,
      narrativeState: false,
      narrativeRelations: false,
      storyTime: true,
    },
    beliefs: {
      current: currentBeliefs,
      history: mode === "author" ? currentBeliefs : [],
    },
  };
}

// ---------------------------------------------------------------------------
// 角色试演双分支隔离内存状态机（严格对齐 RehearsalScene 契约）
// ---------------------------------------------------------------------------

interface DemoRehearsalStepState {
  readonly currentLocationId: string;
  readonly outcome: RehearsalScene["outcome"];
}

interface DemoRehearsalBranchSlot {
  version: number;
  steps: DemoRehearsalStepState[];
  savedSteps?: DemoRehearsalStepState[];
}

interface RehearsalStartLike {
  readonly branch: "a" | "b";
  readonly povCharacter: string;
  readonly asOfChapter: number;
  readonly locationId: string;
}

function buildRehearsalChoicesForLocation(
  doc: WorldAtlasDocument,
  currentLocationId: string,
  asOfChapter: number,
  povCharacter: string,
): readonly RehearsalChoice[] {
  const choices: RehearsalChoice[] = [];
  const locById = new Map(doc.locations.map((l) => [l.id, l]));

  if (currentLocationId === "loc-hongqiao") {
    choices.push({
      id: "move:loc-hangzhou-bay-bridge",
      kind: "move",
      label: "沿沪金南翼线抢渡「金山—乍浦跨海旧桥」",
      hint: asOfChapter === 4 && povCharacter === "陆沉"
        ? "按第 4 章延时旧信认知：西侧检修道仍可通行（约 52 km）"
        : "前往杭州湾北岸桥头核查路况（约 52 km）",
    });
    choices.push({
      id: "move:loc-bund-lock",
      kind: "move",
      label: "经延安高架导流槽前往「外滩三号防潮闸」",
      hint: "与水文官林栖核对黄浦江口防波堤航道（约 18 km）",
    });
    choices.push({
      id: "observe:station-radio",
      kind: "observe",
      label: "监听虹桥站台货运应急频段",
      hint: "在原地收集当前章节已披露的气象与潮位线索",
    });
  } else if (currentLocationId === "loc-hangzhou-bay-bridge") {
    choices.push({
      id: "move:attempt-broken-bridge",
      kind: "move",
      label: "尝试驶上跨海旧桥西侧检修道前往洋山",
      hint: asOfChapter === 4 && povCharacter === "陆沉"
        ? "验证旧信中的通行码是否仍能过桥"
        : "第 3 章起七号桥墩已坍塌，强行通行将受阻",
    });
    choices.push({
      id: "move:loc-hongqiao",
      kind: "move",
      label: "调头沿沪金线北返「虹桥磁浮总站」",
      hint: "放弃陆路跨海，返回内环寻找水路方案（52 km）",
    });
    choices.push({
      id: "observe:bridge-pier",
      kind: "observe",
      label: "用探照灯观测七号桥墩断口水文",
      hint: "确认钢箱梁断裂位置与风暴潮水位（仅试演分支记录）",
    });
  } else if (currentLocationId === "loc-bund-lock") {
    choices.push({
      id: "move:loc-yangshan-relay",
      kind: "move",
      label: "乘重型巡逻艇沿东海防波堤水路前往「洋山深水轨道锚点」",
      hint: "避开杭州湾断桥，走防波堤货运支线（68 km）",
    });
    choices.push({
      id: "move:loc-hongqiao",
      kind: "move",
      label: "沿延安导流槽返回「虹桥磁浮总站」",
      hint: "返回西翼交通枢纽（18 km）",
    });
    choices.push({
      id: "observe:lock-gauge",
      kind: "observe",
      label: "核查外滩防潮闸水下船坞水位表",
      hint: "确认巡逻艇出闸窗口期",
    });
  } else {
    for (const edge of doc.edges) {
      const nextId = edge.fromLocationId === currentLocationId
        ? edge.toLocationId
        : edge.bidirectional && edge.toLocationId === currentLocationId
          ? edge.fromLocationId
          : undefined;
      if (!nextId) continue;
      const target = locById.get(nextId);
      if (!target) continue;
      choices.push({
        id: `move:${target.id}`,
        kind: "move",
        label: `前往「${target.name}」`,
        hint: `${edge.label ?? "登记路线"} · ${edge.distance} km`,
      });
    }
    choices.push({
      id: "observe:local",
      kind: "observe",
      label: `观察「${locById.get(currentLocationId)?.name ?? "当前地点"}」周边环境`,
      hint: "停留原地检视当前章节可见细节",
    });
  }

  return choices;
}

function buildRehearsalScene(
  doc: WorldAtlasDocument,
  baseRevision: string,
  req: RehearsalStartLike,
  slot: DemoRehearsalBranchSlot,
): RehearsalScene {
  const top = slot.steps[slot.steps.length - 1]!;
  const loc = doc.locations.find((l) => l.id === top.currentLocationId)
    ?? doc.locations.find((l) => l.id === req.locationId)
    ?? doc.locations[0]!;

  const envByLoc: Record<string, { env: string; dialogue: string; cast: readonly string[] }> = {
    "loc-hongqiao": {
      env: "【演示试演场景】虹桥磁浮总站七层高架月台笼罩在台风外围雨雾中，东向延安导流槽亮着琥珀色通行灯，南翼货运站台停着待发的重型越野巡检车。",
      dialogue: req.asOfChapter === 4 && req.povCharacter === "陆沉"
        ? "“延时信里写着金山跨海旧桥西侧检修道留了通行码……如果现在南下，天亮前就能赶到洋山。”"
        : "“风暴潮正在顶托内河水位，每一条出城通道都必须核实最新实况。”",
      cast: [req.povCharacter],
    },
    "loc-hangzhou-bay-bridge": {
      env: "【演示试演场景】狂风卷着咸涩海雾拍打金山引桥收费广场，警戒栏杆被吹得东倒西歪，远处海面只有黑沉沉的涛声，原本连成一线的桥面照明在七号墩位置骤然截断。",
      dialogue: "“不对劲……引桥信号灯全灭了，前方的钢箱梁怎么没有回音？”",
      cast: [req.povCharacter],
    },
    "loc-bund-lock": {
      env: "【演示试演场景】外滩三号防潮闸的巨型弧形钢门抵住高出旧岸线四米的黄浦江浊浪，水下廊道的应急巡逻船坞亮着绿灯。",
      dialogue: "“杭州湾陆路已经断了，但东海防波堤内侧的货运支线还能走重型巡逻艇。”",
      cast: req.povCharacter === "陆沉" ? ["陆沉", "林栖"] : ["林栖"],
    },
    "loc-yangshan-relay": {
      env: "【演示试演场景】洋山深水轨道锚点耸立在防波堤尽头，蓝色近地导引光束穿过低垂云幕，离线冷储接口正在等待授权密钥。",
      dialogue: "“赶在潮峰封港前到了。准备接入离线冷储匣。”",
      cast: req.povCharacter === "陆沉" ? ["陆沉", "林栖"] : [req.povCharacter],
    },
  };

  const detail = envByLoc[loc.id] ?? {
    env: `【演示试演场景】${loc.summary ?? `${req.povCharacter}正身处${loc.name}，雨夜风声紧促。`}`,
    dialogue: `“先在${loc.name}确认下一步去向。”`,
    cast: [req.povCharacter],
  };

  return {
    branch: req.branch,
    povCharacter: req.povCharacter,
    asOfChapter: req.asOfChapter,
    locationId: req.locationId,
    baseRevision,
    version: slot.version,
    characterName: req.povCharacter,
    location: { id: loc.id, name: loc.name },
    cast: detail.cast,
    environment: detail.env,
    dialogue: detail.dialogue,
    choices: buildRehearsalChoicesForLocation(doc, loc.id, req.asOfChapter, req.povCharacter),
    outcome: top.outcome,
    step: slot.steps.length - 1,
    canUndo: slot.steps.length > 1,
    canLoad: Boolean(slot.savedSteps && slot.savedSteps.length > 0),
    canRestart: true,
    stale: false,
    notice: `演示样书试演沙盒（分支${req.branch === "a" ? "一" : "二"}独立保存，绝不改写正史地图与章节记忆）`,
  };
}

// ---------------------------------------------------------------------------
// 仅限 demo-shanghai-2077 的内存 API 沙盒拦截器
// ---------------------------------------------------------------------------

export interface Shanghai2077DemoSandbox {
  readonly getDocument: () => WorldAtlasDocument;
  readonly resetDemoData: () => void;
  readonly handleFetch: typeof fetch;
}

export function createShanghai2077DemoSandbox(fallbackFetch: typeof fetch): Shanghai2077DemoSandbox {
  let doc = buildShanghai2077DemoAtlas();
  let revCounter = 1;
  let revision = `demo-rev-${revCounter}`;
  const historyEntries: WorldMapHistoryEntry[] = [
    {
      id: "demo-hist-initial",
      savedAt: new Date(Date.now() - 3600_000).toISOString(),
      revision,
      locationCount: doc.locations.length,
      edgeCount: doc.edges.length,
      factionCount: doc.factions.length,
    },
  ];
  const rehearsalBranches = new Map<string, DemoRehearsalBranchSlot>();

  const resetDemoData = () => {
    doc = buildShanghai2077DemoAtlas();
    revCounter += 1;
    revision = `demo-rev-${revCounter}`;
    rehearsalBranches.clear();
  };

  const jsonResponse = (payload: unknown, status = 200) =>
    new Response(JSON.stringify(payload), {
      status,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });

  const prefix = `/api/books/${encodeURIComponent(DEMO_SHANGHAI_BOOK_ID)}/`;

  const handleFetch: typeof fetch = async (input, init) => {
    const rawUrl = typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
    const parsedUrl = new URL(rawUrl, typeof window !== "undefined" ? window.location.origin : "http://localhost:4567");

    if (!parsedUrl.pathname.startsWith(prefix)) {
      return fallbackFetch(input, init);
    }

    const subPath = parsedUrl.pathname.slice(prefix.length);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();

    if (subPath === "world-map" && method === "GET") {
      const cutoffParam = parsedUrl.searchParams.get("asOfChapter");
      const asOfChapter = cutoffParam ? Number(cutoffParam) : 4;
      const projection = computeShanghai2077Projection(doc, {
        asOfChapter,
        perspectiveMode: "author",
      });
      return jsonResponse({
        ok: true,
        map: doc,
        revision,
        latestWrittenChapter: 4,
        projection,
        syncCandidates: { locations: [], factions: [] },
      });
    }

    if (subPath === "world-map" && method === "PUT") {
      const body = init?.body ? (JSON.parse(String(init.body)) as { map?: WorldAtlasDocument }) : {};
      if (body.map) {
        doc = body.map;
        revCounter += 1;
        revision = `demo-rev-${revCounter}`;
        historyEntries.unshift({
          id: `demo-hist-${revCounter}`,
          savedAt: new Date().toISOString(),
          revision,
          locationCount: doc.locations.length,
          edgeCount: doc.edges.length,
          factionCount: doc.factions.length,
        });
      }
      return jsonResponse({
        ok: true,
        map: doc,
        revision,
      });
    }

    if (subPath === "world-map/projection" && method === "GET") {
      const chRaw = parsedUrl.searchParams.get("asOfChapter");
      const pov = parsedUrl.searchParams.get("pov") ?? undefined;
      const observer = parsedUrl.searchParams.get("observer");
      const asOfChapter = chRaw !== null ? Number(chRaw) : null;
      const perspectiveMode = pov ? "pov" : observer === "reader" ? "reader" : "author";
      const projection = computeShanghai2077Projection(doc, {
        asOfChapter,
        perspectiveMode,
        povCharacter: pov,
      });
      return jsonResponse({
        ok: true,
        projection,
      });
    }

    if (subPath === "world-map/query" && method === "POST") {
      const body = init?.body
        ? (JSON.parse(String(init.body)) as {
            kind: "route" | "continuity";
            fromLocationId?: string;
            toLocationId?: string;
            asOfChapter?: number;
            pov?: string;
            observer?: string;
          })
        : { kind: "continuity" as const };

      const perspectiveMode = body.pov ? "pov" : body.observer === "reader" ? "reader" : "author";
      const projected = computeShanghai2077Projection(doc, {
        asOfChapter: body.asOfChapter ?? null,
        perspectiveMode,
        povCharacter: body.pov,
      });

      if (body.kind === "route" && body.fromLocationId && body.toLocationId) {
        const result = findShortestPath(projected.map, {
          fromLocationId: body.fromLocationId,
          toLocationId: body.toLocationId,
          asOfChapter: body.asOfChapter,
          mode: "ride",
          explicitRoutesOnly: perspectiveMode !== "author",
        });
        return jsonResponse({ ok: true, result });
      }

      const report = detectSpatialContinuityIssues(projected.map, {
        asOfChapter: body.asOfChapter,
      });
      return jsonResponse({ ok: true, report });
    }

    const memoryMatch = /^world-map\/locations\/([^/]+)\/memory$/.exec(subPath);
    if (memoryMatch && method === "GET") {
      const locationId = decodeURIComponent(memoryMatch[1]!);
      const chParam = parsedUrl.searchParams.get("asOfChapter");
      const cutoff = chParam ? Number(chParam) : 6;
      const loc = doc.locations.find((l) => l.id === locationId);
      const pins = doc.characterPins.filter((p) => p.locationId === locationId && p.chapterNumber <= cutoff);

      const chapterMap = new Map<number, Array<{ id: string; kind: "event" | "fact" | "pin"; summary: string; status: string; evidenceText?: string }>>();
      for (const pin of pins) {
        const chMeta = SHANGHAI_2077_DEMO_CHAPTERS.find((c) => c.chapterNumber === pin.chapterNumber);
        const list = chapterMap.get(pin.chapterNumber) ?? [];
        list.push({
          id: pin.id,
          kind: "pin",
          summary: `[演示数据] ${pin.characterName}：${pin.note ?? "到访此地"}`,
          status: "active",
          evidenceText: chMeta?.paragraphs[0],
        });
        chapterMap.set(pin.chapterNumber, list);
      }

      if (locationId === "loc-hangzhou-bay-bridge") {
        if (cutoff >= 3) {
          const list = chapterMap.get(3) ?? [];
          list.push({
            id: "mem-bridge-ch3",
            kind: "event",
            summary: "[演示数据·客观正史] 台风冲毁七号桥墩，跨海旧桥彻底断绝",
            status: "active",
            evidenceText: SHANGHAI_2077_DEMO_CHAPTERS[2]!.paragraphs[1],
          });
          chapterMap.set(3, list);
        }
        if (cutoff >= 4) {
          const list = chapterMap.get(4) ?? [];
          list.push({
            id: "mem-bridge-ch4",
            kind: "fact",
            summary: "[演示数据·角色误信] 陆沉受三天前延时加密信误导，误以为西侧检修道仍可通行",
            status: cutoff >= 5 ? "retracted" : "misbelief",
            evidenceText: SHANGHAI_2077_DEMO_CHAPTERS[3]!.paragraphs[0],
          });
          chapterMap.set(4, list);
        }
      }

      const chapters = Array.from(chapterMap.entries())
        .sort((a, b) => b[0] - a[0])
        .map(([chapterNumber, items]) => ({ chapterNumber, items }));

      return jsonResponse({
        ok: true,
        staleChapters: [],
        memory: loc
          ? {
              locationId: loc.id,
              locationName: loc.name,
              lastSeenChapter: chapters[0]?.chapterNumber ?? null,
              latestStateSummary: loc.summary ?? null,
              openChanges: locationId === "loc-hangzhou-bay-bridge" && cutoff === 4
                ? ["[演示冲突提示] 第4章陆沉主观误信仍可通行 vs 第3章客观已坍塌封闭"]
                : [],
              chapters,
            }
          : null,
      });
    }

    if (subPath === "world-map/streets") {
      return jsonResponse({
        installed: [],
        catalog: [
          {
            id: "demo-shanghai-pack-info",
            name: "长三角细街离线包（演示说明项，内置包已含全球陆海轮廓与华盛顿细街样区）",
            region: "CN-SH",
            bytes: 0,
          },
        ],
      });
    }

    if (subPath === "world-map/rehearsal" && method === "POST") {
      const req = JSON.parse(String(init?.body ?? "{}")) as RehearsalRequest;
      const key = `${req.povCharacter}|${req.asOfChapter}|${req.locationId}|${req.branch}`;
      let slot = rehearsalBranches.get(key);
      if (!slot || req.action === "restart") {
        slot = {
          version: (slot?.version ?? 0) + 1,
          steps: [{ currentLocationId: req.locationId, outcome: null }],
          savedSteps: slot?.savedSteps,
        };
        rehearsalBranches.set(key, slot);
      } else if (req.action === "save") {
        slot.version += 1;
        slot.savedSteps = slot.steps.map((s) => ({ ...s }));
      } else if (req.action === "load" && slot.savedSteps?.length) {
        slot.version += 1;
        slot.steps = slot.savedSteps.map((s) => ({ ...s }));
      } else if (req.action === "undo" && slot.steps.length > 1) {
        slot.version += 1;
        slot.steps = slot.steps.slice(0, -1);
      } else if (req.action === "choose") {
        slot.version += 1;
        const currentLocId = slot.steps[slot.steps.length - 1]!.currentLocationId;
        if (req.choiceId === "move:attempt-broken-bridge") {
          slot.steps.push({
            currentLocationId: currentLocId,
            outcome: {
              kind: "blocked",
              text: "【试演受阻 · 误信揭穿】车头探照灯切开杭州湾雨幕：七号桥墩以南百米钢箱梁早已坠入大海！三天前加密信里的“内部检修道”在昨夜台风登陆时就已不复存在，必须调头另寻水路。",
            },
          });
        } else if (req.choiceId.startsWith("move:")) {
          const targetId = req.choiceId.slice("move:".length);
          const targetLoc = doc.locations.find((l) => l.id === targetId);
          const blockedBridge =
            req.asOfChapter >= 3
            && ((currentLocId === "loc-hangzhou-bay-bridge" && targetId === "loc-yangshan-relay")
              || (currentLocId === "loc-yangshan-relay" && targetId === "loc-hangzhou-bay-bridge"));
          if (blockedBridge) {
            slot.steps.push({
              currentLocationId: currentLocId,
              outcome: {
                kind: "blocked",
                text: "【试演受阻】跨海旧桥七号桥墩坍塌，陆路无法通行，需改走外滩三号防潮闸水路。",
              },
            });
          } else if (targetLoc) {
            slot.steps.push({
              currentLocationId: targetLoc.id,
              outcome: {
                kind: "arrived",
                text: targetLoc.id === "loc-hangzhou-bay-bridge" && req.asOfChapter === 4
                  ? `已沿沪金南翼线赶抵「${targetLoc.name}」引桥——前方桥面照明异常熄灭，旧信声称可通行的检修道情况存疑。`
                  : `已顺利抵达「${targetLoc.name}」。`,
              },
            });
          }
        } else {
          slot.steps.push({
            currentLocationId: currentLocId,
            outcome: {
              kind: "observed",
              text: currentLocId === "loc-hongqiao"
                ? "应急频段夹杂着强磁暴杂音，隐约传来黄浦江口水位逼近警戒线、外滩防潮闸准备闭闸的广播。"
                : currentLocId === "loc-hangzhou-bay-bridge"
                  ? "探照灯照出折断的预应力钢索与翻涌白浪——第七号桥墩确已彻底坍塌，绝无陆路过桥可能。"
                  : "防潮闸水下船坞的重型巡逻艇燃油充足，东海防波堤内侧航道具备夜航条件。",
            },
          });
        }
      }

      const scene = buildRehearsalScene(doc, revision, req, slot);
      return jsonResponse({ ok: true, scene });
    }

    if (subPath === "world-map/history" && method === "GET") {
      return jsonResponse({ ok: true, entries: historyEntries });
    }
    if (subPath === "media-assets" && method === "GET") {
      return jsonResponse({ ok: true, assets: [] });
    }
    if (subPath === "world-map/sync" && method === "POST") {
      return jsonResponse({ ok: true, addedLocations: 0, addedFactions: 0, map: doc, revision });
    }

    return jsonResponse({ ok: true });
  };

  return {
    getDocument: () => doc,
    resetDemoData,
    handleFetch,
  };
}
