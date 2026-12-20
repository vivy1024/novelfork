"""离线全量验证：按 build-offline-map.py 准备依赖，再执行 python -BS packages/novel-plugin/scripts/test_offline_map.py。"""

import gzip
import json
import unittest
from collections import defaultdict
from pathlib import Path

import mapbox_vector_tile
import mercantile
import shapely
from pmtiles.reader import MemorySource, Reader, all_tiles

META = Path(__file__).resolve().parents[1] / "src/engine/world-map/offline-data/world-washington.json"
SPEC = json.loads(META.read_text(encoding="utf-8"))
SOURCE = MemorySource(META.with_suffix(".pmtiles").read_bytes())
ARCHIVE = Reader(SOURCE)


def decode(payload):
    # 解码器默认翻回左下角原点；下文用 EPSG:3857 中的左下角对齐核验。
    return mapbox_vector_tile.decode(gzip.decompress(payload))


def read_at(lon, lat, z):
    tile = mercantile.tile(lon, lat, z)
    data = ARCHIVE.get(z, tile.x, tile.y)
    box = mercantile.xy_bounds(tile)
    unit = (box.right - box.left) / 4096
    x, y = mercantile.xy(lon, lat)
    return decode(data) if data else {}, shapely.Point((x - box.left) / unit, (y - box.bottom) / unit)


class OfflineMapTest(unittest.TestCase):
    def test_world_edges(self):
        # 对照 Natural Earth 原始陆地：白令海峡以西的日界线两侧、赤道太平洋、极区投影边缘。
        land = [(179.95, 68), (-179.95, 68), (0, -85), (15, 22)]
        ocean = [(179, 0), (-179, 0), (0, 85), (0, 0)]
        for lon, lat in land + ocean:
            for z in range(7):
                with self.subTest(lon=lon, lat=lat, z=z):
                    tile, point = read_at(lon, lat, z)
                    features = tile.get("land", {}).get("features", [])
                    on_land = any(shapely.geometry.shape(f["geometry"]).covers(point) for f in features)
                    self.assertEqual(on_land, (lon, lat) in land)

    def test_all_layers(self):
        layers = {layer["id"]: layer for layer in SPEC["vector_layers"]}
        ids = defaultdict(set)
        seen = set()
        for (z, x, y), data in all_tiles(SOURCE):
            self.assertNotIn((z, x, y), seen)
            seen.add((z, x, y))
            tile = decode(data)
            self.assertTrue(tile)
            for name, layer in tile.items():
                info = layers[name]
                self.assertTrue(info["minzoom"] <= z <= info["maxzoom"])
                self.assertEqual((layer["version"], layer["extent"]), (2, 4096))
                self.assertTrue(layer["features"])
                for feature in layer["features"]:
                    ids[z, name].add(feature["id"])
                    self.assertEqual(feature["geometry"]["type"].removeprefix("Multi"), info["geometry"])
                    props = feature["properties"]
                    self.assertEqual(props.keys(), info["fields"].keys())
                    if name == "road" and z < 11:
                        self.assertIn(props["class"], ("S1100", "S1200"))
                    if name == "landmark":
                        self.assertTrue(props["name"])
        self.assertEqual(len(seen), ARCHIVE.header()["addressed_tiles_count"])
        # 按源 ID 去重；有缓冲区的跨片道路、陆地、水面不能重复计数。
        self.assertEqual(len(ids[0, "land"]), 127)
        self.assertEqual(len(ids[6, "place"]), 243)
        self.assertEqual(ids[14, "district"], {int(SPEC["city"]["geoid"])})
        self.assertEqual(len(ids[14, "road"]), 4390)
        self.assertEqual(len(ids[14, "landmark"]), 418)
        self.assertEqual(len(ids[14, "water"]), 141)

    def test_registration(self):
        city = SPEC["city"]
        center = {"layer": "place", "id": int(city["geoid"]), "name": city["name"], "coordinates": city["center"]}
        for sample in [center, *SPEC["registrationSamples"]]:
            lon, lat = sample["coordinates"]
            for z in range(0 if sample == center else 12, SPEC["maxzoom"] + 1):
                with self.subTest(name=sample["name"], z=z):
                    tile, point = read_at(lon, lat, z)
                    layer = tile[sample["layer"]]
                    matches = [f for f in layer["features"] if f["id"] == sample["id"]]
                    self.assertEqual(len(matches), 1)
                    self.assertEqual(matches[0]["properties"]["name"], sample["name"])
                    geom = shapely.geometry.shape(matches[0]["geometry"])
                    # 仅验证源点到切片的量化误差，不推断现实世界测绘精度。
                    self.assertLessEqual(geom.distance(point), 2**0.5 / 2 + 1e-6)


if __name__ == "__main__":
    unittest.main()
