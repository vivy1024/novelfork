import { z } from "zod";

export const streetBounds = z.tuple([
  z.number().min(-180).max(180), z.number().min(-85.051128).max(85.051128),
  z.number().min(-180).max(180), z.number().min(-85.051128).max(85.051128),
]).refine(([w, s, e, n]) => w < e && s < n);
export type StreetBounds = z.infer<typeof streetBounds>;
export const streetRegion = z.object({
  name: z.string().trim().min(1).max(60), bounds: streetBounds, maxZoom: z.number().int().min(7).max(15),
}).strict();
export type StreetRegion = z.infer<typeof streetRegion>;
export const STREET_TILE_LIMIT = 1_000_000;
export function streetTileRect([w, s, e, n]: StreetBounds, zoom: number) {
  const size = 2 ** zoom;
  const x = (lon: number) => (lon + 180) / 360 * size;
  const y = (lat: number) => (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * size;
  return { x0: Math.floor(x(w)), y0: Math.floor(y(n)), x1: Math.ceil(x(e)) - 1, y1: Math.ceil(y(s)) - 1 };
}
export function streetTileCount({ bounds, maxZoom }: Pick<StreetRegion, "bounds" | "maxZoom">) {
  let count = 0;
  for (let z = 7; z <= maxZoom; z++) {
    const { x0, y0, x1, y1 } = streetTileRect(bounds, z);
    count += (x1 - x0 + 1) * (y1 - y0 + 1);
  }
  return count;
}
export const streetId = z.string().regex(/^(planet|[a-f0-9]{24})$/);
export const streetBuild = z.object({
  key: z.string().regex(/^\d{8}\.pmtiles$/), size: z.number().int().positive().max(500_000_000_000),
  version: z.string().regex(/^4\.\d+\.\d+$/), b3sum: z.string().regex(/^[a-f0-9]{64}$/),
});
export type StreetBuild = z.infer<typeof streetBuild>;
export const streetAction = z.discriminatedUnion("action", [
  z.object({ action: z.literal("check") }).strict(),
  z.object({ action: z.literal("install"), key: streetBuild.shape.key, region: streetRegion.optional() }).strict(),
  z.object({ action: z.literal("storage"), location: z.string().min(1).max(20) }).strict(),
  ...(["pause", "resume", "discard", "remove", "verify"] as const).map((action) => z.object({ action: z.literal(action), id: streetId }).strict()),
]);
export type StreetAction = z.infer<typeof streetAction>;
export const streetFile = z.object({
  id: streetId, build: streetBuild, region: streetRegion.optional(), bytes: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/), invalid: z.literal(true).optional(),
});
export type StreetFile = z.infer<typeof streetFile>;
export interface StreetStatus {
  latest?: StreetBuild;
  locations: { id: string; label: string; free: number }[];
  location: string;
  reserve: number;
  installed: StreetFile[];
  job?: {
    id: string; build: StreetBuild; region?: StreetRegion; bytes: number; downloaded: number;
    phase: "planning" | "downloading" | "verifying" | "paused" | "failed";
    error?: string;
  };
  message?: string;
}
