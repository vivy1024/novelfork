import { PMTiles } from "pmtiles";
import { fetchAuthorizedRange } from "@/lib/api-client";
import { streetTileRect, type StreetFile } from "../../../../engine/world-map/street-contract";

let sequence = 0;
/** 精度相同的包共用一个图源；交叠瓦片只取一次。协议地址中不含令牌、书籍或文件路径。 */
export function openStreetTiles(gl: typeof import("maplibre-gl"), path: string, files: StreetFile[],
  lifetime: AbortSignal, onError: () => void) {
  const protocol = `nfstreets${++sequence}`;
  const packs = files.map((file) => {
    const url = `${path}/${file.id}/${file.sha256}`;
    const pm = new PMTiles({
      getKey: () => url,
      async getBytes(offset, length, signal) {
        const end = Math.min(offset + length, file.bytes) - 1;
        return { data: await fetchAuthorizedRange(url, offset, end, file.bytes, signal ? AbortSignal.any([lifetime, signal]) : lifetime) };
      },
    });
    return { pm, region: file.region, zoom: file.region?.maxZoom ?? 15, version: file.build.key };
  }).sort((a, b) => b.version.localeCompare(a.version));
  gl.addProtocol(protocol, async ({ url }, abort) => {
    const match = /:\/\/(\d+)\/(\d+)\/(\d+)\/(\d+)$/.exec(url);
    if (!match) throw new Error("无效的本地瓦片地址");
    const [max, z, x, y] = match.slice(1).map(Number);
    for (const pack of packs) {
      if (pack.zoom !== max || z > max || z < 7) continue;
      if (pack.region) {
        const { x0, x1, y0, y1 } = streetTileRect(pack.region.bounds, z);
        if (x < x0 || x > x1 || y < y0 || y > y1) continue;
      }
      try {
        const tile = await pack.pm.getZxy(z, x, y, abort.signal);
        if (tile) return { data: tile.data };
      } catch {
        if (abort.signal.aborted || lifetime.aborted) break;
        onError();
      }
    }
    return { data: new ArrayBuffer(0) };
  });
  lifetime.addEventListener("abort", () => gl.removeProtocol(protocol), { once: true });
  const zooms = packs.some((pack) => !pack.region) ? [15] : [...new Set(packs.map((pack) => pack.zoom))].sort((a, b) => a - b);
  return zooms.map((maxzoom) => ({ tiles: [`${protocol}://${maxzoom}/{z}/{x}/{y}`], maxzoom }));
}
export type StreetSources = ReturnType<typeof openStreetTiles>;
