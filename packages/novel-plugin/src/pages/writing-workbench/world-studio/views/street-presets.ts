import type { StreetBounds, StreetRegion } from "../../../../engine/world-map/street-contract";

// 都是便于选取的近似矩形，不是行政边界。检索词只用于本地过滤，不属于下载请求。
function preset(name: string, bounds: StreetBounds, maxZoom: number, aliases = "") {
  const region: StreetRegion = { name, bounds, maxZoom };
  return { region, search: `${name} ${aliases}` };
}

function city(name: string, lng: number, lat: number, aliases: string) {
  const round = (n: number) => Number(n.toFixed(4));
  return preset(name, [round(lng - 0.1), round(lat - 0.08), round(lng + 0.1), round(lat + 0.08)], 15, aliases);
}

export const streetPresets = [
  city("上海中心", 121.48, 31.23, "shanghai"), city("北京中心", 116.4, 39.91, "beijing"),
  city("广州中心", 113.27, 23.13, "guangzhou"), city("深圳中心", 114.06, 22.55, "shenzhen"),
  city("杭州中心", 120.16, 30.26, "hangzhou"), city("南京中心", 118.8, 32.06, "nanjing"),
  city("成都中心", 104.07, 30.66, "chengdu"), city("重庆中心", 106.55, 29.56, "chongqing"),
  city("武汉中心", 114.3, 30.58, "wuhan"), city("西安中心", 108.94, 34.26, "xian"),
  city("香港中心", 114.17, 22.29, "hong kong"), city("台北中心", 121.55, 25.04, "taipei"),
  city("东京中心", 139.75, 35.68, "tokyo"), city("首尔中心", 126.98, 37.57, "seoul"),
  city("新加坡中心", 103.85, 1.3, "singapore"), city("曼谷中心", 100.52, 13.75, "bangkok"),
  city("孟买中心", 72.85, 19.03, "mumbai"), city("迪拜中心", 55.27, 25.2, "dubai"),
  city("伦敦中心", -0.13, 51.51, "london"), city("巴黎中心", 2.35, 48.86, "paris"),
  city("柏林中心", 13.4, 52.52, "berlin"), city("罗马中心", 12.49, 41.9, "rome"),
  city("莫斯科中心", 37.62, 55.75, "moscow"), city("伊斯坦布尔中心", 28.98, 41.01, "istanbul"),
  city("纽约中心", -73.99, 40.75, "new york nyc"), city("洛杉矶中心", -118.25, 34.05, "los angeles"),
  city("旧金山中心", -122.42, 37.77, "san francisco"), city("华盛顿特区", -77.04, 38.9, "washington dc"),
  city("多伦多中心", -79.38, 43.65, "toronto"), city("墨西哥城中心", -99.13, 19.43, "mexico city"),
  city("圣保罗中心", -46.63, -23.55, "sao paulo"), city("里约热内卢中心", -43.2, -22.91, "rio de janeiro"),
  city("开罗中心", 31.24, 30.05, "cairo"), city("内罗毕中心", 36.82, -1.29, "nairobi"),
  city("悉尼中心", 151.21, -33.87, "sydney"), city("墨尔本中心", 144.96, -37.81, "melbourne"),
  preset("上海市", [120.8, 30.65, 122.1, 31.9], 12, "shanghai"), preset("北京市", [115.4, 39.4, 117.6, 41.1], 12, "beijing"),
  preset("天津市", [116.7, 38.5, 118.1, 40.3], 12), preset("重庆市", [105.2, 28.1, 110.3, 32.3], 10),
  preset("广东省", [109.6, 20.1, 117.4, 25.6], 10), preset("浙江省", [118, 27, 123.1, 31.3], 10),
  preset("江苏省", [116.3, 30.7, 122.1, 35.2], 10), preset("安徽省", [114.8, 29.3, 119.7, 34.7], 10),
  preset("福建省", [115.8, 23.5, 120.8, 28.4], 10), preset("江西省", [113.5, 24.4, 118.5, 30.1], 10),
  preset("湖北省", [108.3, 29, 116.2, 33.4], 10), preset("湖南省", [108.7, 24.6, 114.3, 30.2], 10),
  preset("四川省", [97.2, 26, 108.6, 34.4], 9), preset("云南省", [97.5, 21.1, 106.3, 29.3], 9),
  preset("贵州省", [103.5, 24.5, 109.7, 29.3], 10), preset("广西壮族自治区", [104.4, 20.8, 112.1, 26.4], 10),
  preset("山东省", [114.7, 34.3, 122.8, 38.5], 10), preset("山西省", [110.2, 34.5, 114.6, 40.8], 10),
  preset("河南省", [110.3, 31.3, 116.7, 36.5], 10), preset("河北省", [113.4, 36, 119.9, 42.7], 10),
  preset("陕西省", [105.4, 31.6, 111.3, 39.6], 10), preset("甘肃省", [92.2, 32.5, 108.8, 42.9], 9),
  preset("辽宁省", [118.8, 38.7, 125.8, 43.6], 10), preset("吉林省", [121.5, 40.8, 131.4, 46.4], 10),
  preset("黑龙江省", [121, 43.4, 135.2, 53.6], 9), preset("内蒙古自治区", [97, 37.3, 126.2, 53.5], 8),
  preset("青海省", [89.3, 31.5, 103.1, 39.3], 9), preset("宁夏回族自治区", [104.2, 35.2, 107.7, 39.4], 10),
  preset("西藏自治区", [78.3, 26.8, 99.2, 36.6], 9), preset("新疆维吾尔自治区", [73.4, 34.3, 96.5, 49.3], 8),
  preset("海南岛", [108.5, 18, 111.2, 20.2], 11, "海南省"), preset("台湾岛", [119.9, 21.8, 122.1, 25.4], 11, "台湾省"),
  preset("中国", [73.4, 17.9, 135.2, 53.7], 7, "china"), preset("日本", [122.8, 24, 146, 45.7], 8, "japan"),
  preset("韩国", [125, 33, 130, 38.7], 9, "korea"), preset("印度", [68, 7.8, 97.5, 35.7], 7, "india"),
  preset("泰国", [97.3, 5.5, 105.7, 20.6], 8, "thailand"), preset("澳大利亚", [112.8, -43.9, 153.8, -10], 7, "australia"),
  preset("美国本土（连续 48 州）", [-124.9, 24.3, -66.8, 49.5], 7, "usa united states"), preset("加拿大", [-141, 41.6, -52.5, 83.2], 7, "canada"),
  preset("巴西", [-74, -33.9, -34.7, 5.4], 7, "brazil"), preset("英国", [-8.3, 49.8, 2, 61], 8, "uk britain"),
  preset("法国本土", [-5.2, 41.3, 9.7, 51.2], 8, "france"), preset("德国", [5.8, 47.2, 15.1, 55.1], 8, "germany"),
  preset("意大利", [6.6, 35.4, 18.6, 47.2], 8, "italy"), preset("埃及", [24.6, 21.8, 37, 31.8], 8, "egypt"),
];
