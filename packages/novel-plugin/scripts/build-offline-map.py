"""仅供维护者重建数据；产品不执行 Python，也不在运行时下载上游数据。

仓库根目录，Git Bash（使用全新的临时依赖目录，完成后清理该目录）：
  export PYTHONPATH=.narrafork/artifacts/map-deps
  python -m pip install --target "$PYTHONPATH" -r packages/novel-plugin/scripts/offline-map-requirements.txt
  python -BS packages/novel-plugin/scripts/build-offline-map.py
可选 --source-dir 路径：只读该目录内以 URL 原名保存的六份 ZIP，禁止回退联网。
可选 --check：重新生成后做逐字节比对，不写入。压缩库版本也会影响哈希。
"""

import argparse
import gzip
import hashlib
import json
from io import BytesIO
from pathlib import Path
from urllib.request import urlopen
from zipfile import ZipFile

import mapbox_vector_tile
import mercantile
import shapefile
import shapely
from mapbox_vector_tile.encoder import on_invalid_geometry_raise
from pmtiles.tile import Compression, TileType, zxy_to_tileid
from pmtiles.writer import Writer
from pyproj import Transformer

META = Path(__file__).resolve().parents[1] / "src/engine/world-map/offline-data/world-washington.json"
ARCHIVE = META.with_suffix(".pmtiles")
SPEC = json.loads(META.read_text(encoding="utf-8"))
CITY = SPEC["city"]
LAYERS = {layer["id"]: layer for layer in SPEC["vector_layers"]}
GLOBAL_ZOOM = LAYERS["land"]["maxzoom"]
EXTENT = 4096
# 固定使用 EPSG:1188 的零平移，避免因本机安装的地区网格不同而改变坐标。
TO_WGS84 = Transformer.from_pipeline("urn:ogc:def:coordinateOperation:EPSG::1188")
TO_METERS = Transformer.from_crs(4326, 3857, always_xy=True)


def records(key, source_dir):
    source = SPEC["sources"][key]
    url = source["url"]
    name = url.rsplit("/", 1)[1]
    if source_dir is None:
        with urlopen(url, timeout=45) as response:
            raw = response.read()
    else:
        raw = (source_dir / name).read_bytes()
    if hashlib.sha256(raw).hexdigest() != source["sha256"]:
        raise ValueError(f"{name} 与固定来源不符，请复核版本、许可和样区后再更新哈希。")
    # 不将上游 ZIP 解压到磁盘，只按预期名称读取散列已核对的文件。
    with ZipFile(BytesIO(raw)) as archive:
        parts = {ext: BytesIO(archive.read(name[:-3] + ext)) for ext in ("shp", "shx", "dbf")}
        with shapefile.Reader(**parts) as reader:
            for item in reader.iterShapeRecords():
                geom = shapely.geometry.shape(item.shape.__geo_interface__)
                if key == "land":
                    # Natural Earth 110m 的一条环自交，先修复，再裁掉投影外的南极区域。
                    if not geom.is_valid:
                        geom = shapely.make_valid(geom, method="structure", keep_collapsed=False)
                    geom = geom.intersection(shapely.box(*SPEC["bounds"]))
                if source["license"] == "census":
                    geom = shapely.transform(geom, TO_WGS84.transform, interleaved=False)
                yield item.record, geom


def load_layers(source_dir):
    layers = {name: [] for name in LAYERS}

    def add(layer, fid, geom, props, minzoom=0, maxzoom=SPEC["maxzoom"]):
        projected = shapely.transform(geom, TO_METERS.transform, interleaved=False)
        layers[layer].append((minzoom, maxzoom, projected, {"id": int(fid), "properties": props}))

    for row, geom in records("land", source_dir):
        add("land", row.oid, geom, {})
    for row, geom in records("cities", source_dir):
        # 样区全程使用同一 TIGER 内点，不能在换级时跳回 Natural Earth 概略位置。
        if row.ne_id != 1159151573:
            props = {"name": row.name, "rank": row.scalerank, "sample": False}
            add("place", row.ne_id, geom, props, min(row.scalerank, GLOBAL_ZOOM), GLOBAL_ZOOM)
    for row, geom in records("district", source_dir):
        center = TO_WGS84.transform(float(row.INTPTLON), float(row.INTPTLAT))
        if (row.GEOID, list(center), list(geom.bounds)) != (CITY["geoid"], CITY["center"], CITY["bounds"]):
            raise ValueError("样区内点或边界与清单不一致。")
        add("district", row.GEOID, geom, {"name": CITY["name"]})
        add("place", row.GEOID, shapely.Point(center), {"name": CITY["name"], "rank": 0, "sample": True})
    for layer, id_field in [("water", "HYDROID"), ("road", "LINEARID"), ("landmark", "POINTID")]:
        for row, geom in records(layer, source_dir):
            if layer == "landmark" and not row.FULLNAME:
                continue
            local = layer == "road" and row.MTFCC not in ("S1100", "S1200")
            add(layer, row[id_field], geom, {"name": row.FULLNAME, "class": row.MTFCC}, 11 if local else 0)
    return layers


def zoom_index(layers, z):
    # 整个缩放级先统一简化、量化，再分片，避免相邻瓦片使用不同的边缘顶点。
    width = 2 * mercantile.xy(180, 0)[0] / (1 << z)
    unit = width / EXTENT
    for name, features in layers.items():
        layer = LAYERS[name]
        if layer["minzoom"] <= z <= layer["maxzoom"]:
            geoms, rows = zip(*[(g, row) for lo, hi, g, row in features if lo <= z <= hi])
            if layer["geometry"] != "Point":
                geoms = shapely.set_precision(shapely.simplify(geoms, 1.5 * unit), unit)
            yield name, shapely.STRtree(geoms), rows


def encode_tile(index, tile):
    bounds = mercantile.xy_bounds(tile)
    box = shapely.box(*bounds)
    pad = (bounds.right - bounds.left) * 64 / EXTENT
    padded = shapely.box(bounds.left - pad, bounds.bottom - pad, bounds.right + pad, bounds.top + pad)
    layers = []
    for name, tree, rows in index:
        kind = LAYERS[name]["geometry"]
        clip = box if kind == "Point" else padded
        features = []
        # STRtree 的返回顺序不是接口保证；按原始记录顺序编码。
        for i in sorted(tree.query(clip)):
            geom = tree.geometries[i]
            if kind != "Point":
                geom = geom.intersection(clip)
            if geom.geom_type == "GeometryCollection":
                geom = shapely.union_all([g for g in geom.geoms if g.geom_type.endswith(kind)])
            if not geom.is_empty and geom.geom_type.endswith(kind):
                features.append({**rows[i], "geometry": geom})
        if features:
            layers.append({"name": name, "features": features})
    if layers:
        options = {"quantize_bounds": bounds, "extents": EXTENT, "on_invalid_geometry": on_invalid_geometry_raise}
        return gzip.compress(mapbox_vector_tile.encode(layers, default_options=options), compresslevel=9, mtime=0)


def tile_id(t):
    return zxy_to_tileid(t.z, t.x, t.y)


def build(source_dir):
    layers = load_layers(source_dir)
    out = BytesIO()
    writer = Writer(out)
    for z in range(SPEC["minzoom"], SPEC["maxzoom"] + 1):
        area = SPEC["bounds"] if z <= GLOBAL_ZOOM else CITY["bounds"]
        index = list(zoom_index(layers, z))
        for tile in sorted(mercantile.tiles(*area, z), key=tile_id):
            data = encode_tile(index, tile)
            if data:
                writer.write_tile(tile_id(tile), data)
    header = {
        "tile_type": TileType.MVT, "tile_compression": Compression.GZIP,
        "min_lat_e7": round(SPEC["bounds"][1] * 1e7), "max_lat_e7": round(SPEC["bounds"][3] * 1e7),
        "center_zoom": CITY["zoom"], "center_lon_e7": round(CITY["center"][0] * 1e7),
        "center_lat_e7": round(CITY["center"][1] * 1e7),
    }
    # 摘要只在旁车清单中存储，避免循环哈希。范围、署名和来源也内嵌于单包。
    writer.finalize(header, {k: v for k, v in SPEC.items() if k not in ("sha256", "bytes")})
    return out.getvalue()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-dir", type=Path)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    content = build(args.source_dir)
    digest = hashlib.sha256(content).hexdigest()
    if len(content) > 3 * 1024 * 1024:
        raise ValueError(f"数据包超出预算：{len(content)} 字节。")
    if args.check:
        if content != ARCHIVE.read_bytes() or (digest, len(content)) != (SPEC["sha256"], SPEC["bytes"]):
            raise ValueError("重建结果不一致，检查依赖、压缩库版本和清单。")
    else:
        ARCHIVE.write_bytes(content)
        SPEC.update(sha256=digest, bytes=len(content))
        META.write_text(json.dumps(SPEC, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
    print(f"{ARCHIVE.name}: {len(content)} bytes, SHA-256 {digest}")
