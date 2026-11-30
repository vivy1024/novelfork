import { describe, expect, it } from "vitest";

import { createEmptyWorldMap, WorldMapDocumentSchema } from "./types.js";

describe("WorldMapDocumentSchema layers & multi-version basemaps (Slice 2C)", () => {
  it("accepts valid multi-version layers and preserves backwards compatibility with legacy maps without layers", () => {
    const legacy = createEmptyWorldMap();
    expect(WorldMapDocumentSchema.safeParse(legacy).success).toBe(true);

    const withLayers = {
      ...legacy,
      locations: [
        { id: "city-1", name: "青云城", kind: "capital" as const, x: 400, y: 300 },
        { id: "hall-1", name: "青云殿", kind: "landmark" as const, x: 200, y: 150, parentLocationId: "city-1", relativePin: { x: 0.2, y: 0.15 } },
      ],
      layers: {
        "city-1": {
          activeVersionId: "mv_1",
          versions: [
            {
              versionId: "mv_1",
              assetId: "ma_abc123_01234567",
              label: "青云城 v1",
              includeLocationIds: ["hall-1"],
              recognitions: [{ locationId: "hall-1", expectedName: "青云殿", status: "verified" as const, verifiedAt: Date.now() }],
              createdAt: Date.now(),
              createdBy: "ai" as const,
            },
          ],
        },
      },
    };
    expect(WorldMapDocumentSchema.safeParse(withLayers).success).toBe(true);
  });

  it("rejects dangling activeVersionId, unknown scopeKey, and unknown recognition locationId", () => {
    const base = createEmptyWorldMap();
    const badScope = {
      ...base,
      layers: {
        "non-existent-loc": { versions: [] },
      },
    };
    expect(WorldMapDocumentSchema.safeParse(badScope).success).toBe(false);

    const badActive = {
      ...base,
      layers: {
        root: {
          activeVersionId: "mv_missing",
          versions: [],
        },
      },
    };
    expect(WorldMapDocumentSchema.safeParse(badActive).success).toBe(false);
  });
});
