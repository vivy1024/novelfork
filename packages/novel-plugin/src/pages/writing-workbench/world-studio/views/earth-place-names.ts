import type { ExpressionSpecification } from "maplibre-gl";

export type EarthLabelLanguage = "zh-CN" | "en" | "local";

// 内置包的 Natural Earth 城市只保留原名，西安样区使用 OSM 中文地名。
// 只为此包补译，不能用裸同名匹配外部街道包，更不能翻译作者的故事地点。
export const worldPlaceNamesZh: Readonly<Record<string, string>> = {
  "Los Angeles": "洛杉矶", "New York": "纽约", London: "伦敦", Istanbul: "伊斯坦布尔",
  Riyadh: "利雅得", "Cape Town": "开普敦", Moscow: "莫斯科", "Mexico City": "墨西哥城",
  Lagos: "拉各斯", Rome: "罗马", Beijing: "北京", Nairobi: "内罗毕", Jakarta: "雅加达",
  Bogota: "波哥大", Cairo: "开罗", Shanghai: "上海", Tokyo: "东京", Mumbai: "孟买",
  Paris: "巴黎", Santiago: "圣地亚哥", Kolkata: "加尔各答", "Rio de Janeiro": "里约热内卢",
  "São Paulo": "圣保罗", Sydney: "悉尼", Singapore: "新加坡", "Hong Kong": "香港",
  "西安市": "西安", "San Francisco": "旧金山", Denver: "丹佛", Houston: "休斯敦",
  Miami: "迈阿密", Atlanta: "亚特兰大", Chicago: "芝加哥", Caracas: "加拉加斯", Madrid: "马德里",
  Dakar: "达喀尔", Casablanca: "卡萨布兰卡", Monterrey: "蒙特雷", Vancouver: "温哥华", Toronto: "多伦多",
  Kyiv: "基辅", Dubai: "迪拜", Tashkent: "塔什干", Geneva: "日内瓦", Stockholm: "斯德哥尔摩",
  Bangkok: "曼谷", Amsterdam: "阿姆斯特丹", Seoul: "首尔", Manila: "马尼拉", Berlin: "柏林",
  "Ürümqi": "乌鲁木齐", Chengdu: "成都", "Ōsaka": "大阪", "New Delhi": "新德里",
  Bengaluru: "班加罗尔", Athens: "雅典", Baghdad: "巴格达", "Addis Ababa": "亚的斯亚贝巴",
  Tehran: "德黑兰", Kabul: "喀布尔", Vienna: "维也纳", Taipei: "台北", Lima: "利马",
  "Buenos Aires": "布宜诺斯艾利斯", Johannesburg: "约翰内斯堡", Kinshasa: "金沙萨",
  Melbourne: "墨尔本", Auckland: "奥克兰", Lisbon: "里斯本", Dublin: "都柏林", Monrovia: "蒙罗维亚",
  Havana: "哈瓦那", "Santo Domingo": "圣多明各", Accra: "阿克拉", Abidjan: "阿比让", Ankara: "安卡拉",
  Budapest: "布达佩斯", Sanaa: "萨那", Bucharest: "布加勒斯特", Damascus: "大马士革", Khartoum: "喀土穆",
  Oslo: "奥斯陆", Warsaw: "华沙", Prague: "布拉格", "Kuwait City": "科威特城", Tripoli: "的黎波里",
  "Tel Aviv": "特拉维夫", Helsinki: "赫尔辛基", "København": "哥本哈根", Brussels: "布鲁塞尔",
  Algiers: "阿尔及尔", Hanoi: "河内", Pyongyang: "平壤", "Kuala Lumpur": "吉隆坡", Dhaka: "达卡",
  Yangon: "仰光", "Brasília": "巴西利亚", "Dar es Salaam": "达累斯萨拉姆", Luanda: "罗安达",
  Ottawa: "渥太华", "Reykjavík": "雷克雅未克", "Chișinău": "基希讷乌", Vilnius: "维尔纽斯",
  Riga: "里加", Zagreb: "萨格勒布", Tallinn: "塔林", Tbilisi: "第比利斯", Belgrade: "贝尔格莱德",
  Tirana: "地拉那", Sofia: "索非亚", Minsk: "明斯克", Sarajevo: "萨拉热窝", Bishkek: "比什凯克",
  "Nur-Sultan": "阿斯塔纳", Ulaanbaatar: "乌兰巴托", "Guatemala City": "危地马拉城",
  Tegucigalpa: "特古西加尔巴", Georgetown: "乔治敦", "Port-au-Prince": "太子港", Paramaribo: "帕拉马里博",
  Managua: "马那瓜", "Panama City": "巴拿马城", "San José": "圣何塞", "San Salvador": "圣萨尔瓦多",
  Kingston: "金斯敦", Belmopan: "贝尔莫潘", Nassau: "拿骚", Freetown: "弗里敦", Rabat: "拉巴特",
  Bissau: "比绍", Nouakchott: "努瓦克肖特", Bamako: "巴马科", Conakry: "科纳克里",
  Yamoussoukro: "亚穆苏克罗", Ouagadougou: "瓦加杜古", Praia: "普拉亚", "Lomé": "洛美", Tunis: "突尼斯市",
  Kampala: "坎帕拉", Niamey: "尼亚美", Abuja: "阿布贾", Amman: "安曼", "N'Djamena": "恩贾梅纳",
  Malabo: "马拉博", Asmara: "阿斯马拉", Libreville: "利伯维尔", Beirut: "贝鲁特", Bangui: "班吉",
  "Yaoundé": "雅温得", Yerevan: "埃里温", Cotonou: "科托努", Hargeisa: "哈尔格萨", "São Tomé": "圣多美",
  Valletta: "瓦莱塔", Jerusalem: "耶路撒冷", Nicosia: "尼科西亚", "Abu Dhabi": "阿布扎比",
  Ashgabat: "阿什哈巴德", Dushanbe: "杜尚别", Islamabad: "伊斯兰堡", Kathmandu: "加德满都",
  Mogadishu: "摩加迪沙", Muscat: "马斯喀特", Colombo: "科伦坡", Baku: "巴库", Thimphu: "廷布",
  "Malé": "马累", Vientiane: "万象", "Bandar Seri Begawan": "斯里巴加湾市", "Phnom Penh": "金边",
  Naypyidaw: "内比都", "Nuku'alofa": "努库阿洛法", Apia: "阿皮亚", Montevideo: "蒙得维的亚",
  "Asunción": "亚松森", Quito: "基多", "Valparaíso": "瓦尔帕莱索", Sucre: "苏克雷", "La Paz": "拉巴斯",
  Lusaka: "卢萨卡", Harare: "哈拉雷", Bloemfontein: "布隆方丹", Pretoria: "比勒陀利亚",
  Maputo: "马普托", Windhoek: "温得和克", Maseru: "马塞卢", Lilongwe: "利隆圭", Brazzaville: "布拉柴维尔",
  Gaborone: "哈博罗内", Antananarivo: "塔那那利佛", Victoria: "维多利亚", Dili: "帝力",
  "Port Vila": "维拉港", "Port Moresby": "莫尔兹比港", Honiara: "霍尼亚拉", Suva: "苏瓦",
  Canberra: "堪培拉", Wellington: "惠灵顿", "The Hague": "海牙", Ljubljana: "卢布尔雅那",
  Bratislava: "布拉迪斯拉发", Podgorica: "波德戈里察", Bern: "伯尔尼", Pristina: "普里什蒂纳",
  Skopje: "斯科普里", Laayoune: "阿尤恩", Doha: "多哈", Manama: "麦纳麦", Kyoto: "京都",
  "Port-of-Spain": "西班牙港", Roseau: "罗索", Bridgetown: "布里奇顿", Kingstown: "金斯敦",
  Castries: "卡斯特里", Basseterre: "巴斯特尔", "Saint George's": "圣乔治", "Saint John's": "圣约翰",
  Banjul: "班珠尔", "Porto-Novo": "波多诺伏", Juba: "朱巴", Djibouti: "吉布提市",
  "Sri Jayawardenepura Kotte": "斯里贾亚瓦德纳普拉科特", Putrajaya: "布城", Baguio: "碧瑶",
  Kigali: "基加利", Dodoma: "多多马", Bujumbura: "布琼布拉", "Port Louis": "路易港",
  Mbabane: "姆巴巴内", Luxembourg: "卢森堡市", Vaduz: "瓦杜兹", Andorra: "安道尔城", Monaco: "摩纳哥",
  "Vatican City": "梵蒂冈城", "San Marino": "圣马力诺", "Bir Lehlou": "比尔莱赫卢", Melekeok: "梅莱凯奥克",
  Palikir: "帕利基尔", Majuro: "马朱罗", Tarawa: "塔拉瓦", Funafuti: "富纳富提", Moroni: "莫罗尼", Lobamba: "洛班巴",
};

export function earthLabel(language: EarthLabelLanguage, bundledCity = false): ExpressionSpecification {
  const name: ExpressionSpecification = ["get", "name"];
  if (language === "local") return name;
  if (language === "en") return ["coalesce", ["get", "name:en"], ["get", "name_en"], name];
  // 中文模式只显示明确的中文名或内置城市译名；无译名时不显示，不退回外文原名。
  const zh: ExpressionSpecification[] = [["get", "name:zh"], ["get", "name:zh-Hans"], ["get", "name_zh"]];
  if (bundledCity) zh.push(["get", ["to-string", name], ["literal", worldPlaceNamesZh]]);
  return ["coalesce", ...zh, ""];
}
