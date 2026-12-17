#!/usr/bin/env python3
"""
3D Artificial Structure / Building / Viaduct Greedy-Mesh Extractor for rail-map.

Separates natural terrain from man-made structures (buildings, stations, viaducts,
bridges, roofs, glass facades) and builds ultra-compact gzipped binary quad meshes:
  dist/bldg/{rx}/{rz}.bin   (gzipped BLDG v1: 12 bytes/quad uncompressed, ~3-4 B/quad gzipped)
  dist/bldg/index.json      (list of regions that contain 3D building meshes)

Strictly READ-ONLY on the Minecraft world directory. Zero external dependencies.
"""
import argparse
import glob
import gzip
import hashlib
import json
import math
import multiprocessing as mp
import os
import re
import struct
import sys
import time
import zlib
from collections import defaultdict

BLDG_ALGO_VER = 1

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import render_regions as rr  # reuse fast color table

# ---------------------------------------------------------------------------
# Natural Terrain vs. Artificial Structure Classifier
# ---------------------------------------------------------------------------
NATURAL_EXACT = frozenset({
    # Air / technical invisible
    "minecraft:air", "minecraft:cave_air", "minecraft:void_air",
    "minecraft:barrier", "minecraft:light", "minecraft:structure_void",
    # Core natural terrain & underground
    "minecraft:bedrock", "minecraft:stone", "minecraft:deepslate",
    "minecraft:granite", "minecraft:diorite", "minecraft:andesite",
    "minecraft:tuff", "minecraft:calcite", "minecraft:smooth_basalt",
    "minecraft:basalt", "minecraft:obsidian", "minecraft:magma_block",
    "minecraft:infested_stone", "minecraft:infested_deepslate",
    "minecraft:dripstone_block", "minecraft:pointed_dripstone",
    "minecraft:amethyst_block", "minecraft:budding_amethyst",
    "minecraft:amethyst_cluster", "minecraft:small_amethyst_bud",
    "minecraft:medium_amethyst_bud", "minecraft:large_amethyst_bud",
    "minecraft:sculk", "minecraft:sculk_vein", "minecraft:sculk_catalyst",
    "minecraft:sculk_sensor", "minecraft:sculk_shrieker",
    "minecraft:bone_block", "minecraft:raw_iron_block",
    "minecraft:raw_copper_block", "minecraft:raw_gold_block",
    # Natural surface soils / sand / water / ice / snow
    "minecraft:grass_block", "minecraft:dirt", "minecraft:coarse_dirt",
    "minecraft:rooted_dirt", "minecraft:podzol", "minecraft:mycelium",
    "minecraft:mud", "minecraft:muddy_mangrove_roots", "minecraft:clay",
    "minecraft:gravel", "minecraft:sand", "minecraft:red_sand",
    "minecraft:sandstone", "minecraft:red_sandstone",
    "minecraft:snow", "minecraft:snow_block", "minecraft:powder_snow",
    "minecraft:ice", "minecraft:packed_ice", "minecraft:blue_ice",
    "minecraft:water", "minecraft:lava", "minecraft:bubble_column",
    # Natural plants / moss / vines / underwater flora
    "minecraft:grass", "minecraft:tall_grass", "minecraft:fern", "minecraft:large_fern",
    "minecraft:dead_bush", "minecraft:seagrass", "minecraft:tall_seagrass",
    "minecraft:kelp", "minecraft:kelp_plant", "minecraft:lily_pad",
    "minecraft:sugar_cane", "minecraft:cactus", "minecraft:bamboo",
    "minecraft:bamboo_sapling", "minecraft:sweet_berry_bush",
    "minecraft:moss_block", "minecraft:moss_carpet", "minecraft:azalea",
    "minecraft:flowering_azalea", "minecraft:big_dripleaf", "minecraft:big_dripleaf_stem",
    "minecraft:small_dripleaf", "minecraft:spore_blossom", "minecraft:vine",
    "minecraft:hanging_roots", "minecraft:glow_lichen", "minecraft:cave_vines",
    "minecraft:cave_vines_plant", "minecraft:brown_mushroom", "minecraft:red_mushroom",
    "minecraft:brown_mushroom_block", "minecraft:red_mushroom_block",
    "minecraft:mushroom_stem", "minecraft:pumpkin", "minecraft:melon", "minecraft:cocoa",
    "minecraft:bee_nest", "minecraft:cobweb", "minecraft:pink_petals",
    # Natural badlands terracotta
    "minecraft:terracotta", "minecraft:white_terracotta", "minecraft:orange_terracotta",
    "minecraft:yellow_terracotta", "minecraft:light_gray_terracotta",
    "minecraft:brown_terracotta", "minecraft:red_terracotta",
    # Natural flowers
    "minecraft:dandelion", "minecraft:poppy", "minecraft:blue_orchid",
    "minecraft:allium", "minecraft:azure_bluet", "minecraft:red_tulip",
    "minecraft:orange_tulip", "minecraft:white_tulip", "minecraft:pink_tulip",
    "minecraft:oxeye_daisy", "minecraft:cornflower", "minecraft:lily_of_the_valley",
    "minecraft:sunflower", "minecraft:lilac", "minecraft:rose_bush", "minecraft:peony",
    # Mod natural stones / fluids / geodes / cave clutter
    "create:limestone", "create:asurine", "create:ochrum",
    "create:veridium", "create:scoria", "create:crimsite",
    "projectred_exploration:marble",
    "railcraft:quarried_stone", "railcraft:abyssal_stone",
    "powah:dry_ice", "pneumaticcraft:oil",
    "trafficcraft:salt", "mekanism:block_salt",
    "rftoolsbase:dimensionalshard_overworld",
    "old_infrastructure:silverore",
    "supplementaries:urn",
    "tconstruct:earth_slime_crystal_block", "tconstruct:budding_earth_slime_crystal",
    "tconstruct:earth_slime_crystal_cluster", "tconstruct:small_earth_slime_crystal_bud",
    "tconstruct:medium_earth_slime_crystal_bud", "tconstruct:large_earth_slime_crystal_bud",
    "tconstruct:steel_cluster",
})

# Skip rail/track/tiny non-structural blocks so they don't bloat or fight our curved 3D rail ribbons
SKIP_TINY_SUBSTRINGS = (
    "rail", "track", "torch", "button", "pressure_plate", "lever",
    "redstone_wire", "tripwire", "string", "carpet", "sign",
    "flower", "tulip", "daisy", "poppy", "orchid", "blossom",
    "grass", "fern", "bush", "sapling", "leaves", "foliage", "vine",
    "crop", "wheat", "carrot", "potato", "beetroot", "berry", "herb",
    "mushroom", "coral", "kelp", "seagrass", "lily", "reed", "moss",
    "cable", "wire", "pipe", "duct", "conduit", "pantograph", "catenary",
    "insulator", "signal", "signage", "fluorescent", "candle", "lantern",
    "chain", "ladder", "scaffold", "snow_layer", "fire", "ash",
)

# Keep these even if they match a substring above (e.g. "railcraft:*_brick", "mtr:platform*", "girder")
KEEP_EXACT_PREFIXES = (
    "mtr:platform",
    "mtr:escalator",
    "mtr:station_color",
    "mtr:glass_fence",
    "mtr:psd_",
    "mtr:apg_",
    "create:metal_girder",
    "create:copycat_",
    "copycats:",
    "railcraft:quarried_paver",
    "railcraft:quarried_brick",
    "railcraft:abyssal_brick",
    "railcraft:fitted_",
)

GLASS_SUBSTRINGS = ("glass", "window", "psd_", "apg_")

VANILLA_WORLDGEN_STRUCTS = frozenset({
    "minecraft:village_plains", "minecraft:village_savanna", "minecraft:village_snowy",
    "minecraft:village_desert", "minecraft:village_taiga", "minecraft:pillager_outpost",
    "minecraft:mansion", "minecraft:shipwreck", "minecraft:ocean_ruin_cold",
    "minecraft:ocean_ruin_warm", "minecraft:ruined_portal", "minecraft:ruined_portal_ocean",
    "minecraft:ruined_portal_mountain", "minecraft:monument", "minecraft:mineshaft",
    "minecraft:mineshaft_mesa", "minecraft:stronghold", "minecraft:ancient_city",
    "minecraft:trail_ruins", "apotheosis:tower_main", "apotheosis:tower_sand",
    "apotheosis:tower_spruce", "apotheosis:tower_leaf", "ae2:meteorite",
})

_CLS_CACHE = {}


def classify_block(name: str):
    """Returns (cls, r, g, b): cls=0 ignore, 1 opaque building, 2 translucent glass."""
    hit = _CLS_CACHE.get(name)
    if hit is not None:
        return hit

    if name in NATURAL_EXACT or ":" not in name:
        res = (0, 0, 0, 0)
        _CLS_CACHE[name] = res
        return res

    ns, path = name.split(":", 1)

    # Check explicit structural overrides first (platforms, girders, copycats, railcraft bricks)
    forced_keep = name.startswith(KEEP_EXACT_PREFIXES)

    if not forced_keep:
        # Natural ores / logs / wood trunks / leaves
        if path.endswith(("_ore", "_log", "_wood", "_bark", "_leaves", "_sapling", "_stem", "_hyphae")):
            res = (0, 0, 0, 0)
            _CLS_CACHE[name] = res
            return res
        if "_ore_" in path or path.startswith("ore_") or "deepslate_ore_" in path:
            res = (0, 0, 0, 0)
            _CLS_CACHE[name] = res
            return res
        if ns == "alltheores" and path.startswith("raw_") and path.endswith("_block"):
            res = (0, 0, 0, 0)
            _CLS_CACHE[name] = res
            return res
        # Skip tracks, rails, plants, cables, tiny clutter
        if any(sub in path for sub in SKIP_TINY_SUBSTRINGS):
            res = (0, 0, 0, 0)
            _CLS_CACHE[name] = res
            return res

    is_glass = any(g in path for g in GLASS_SUBSTRINGS)
    r, g, b = _building_color(name, ns, path, is_glass)
    # Quantize to 8-step buckets for much higher Greedy Meshing merge ratio while staying visually faithful
    r = min(255, (r + 4) & 0xF8)
    g = min(255, (g + 4) & 0xF8)
    b = min(255, (b + 4) & 0xF8)
    res = (2 if is_glass else 1, r, g, b)
    _CLS_CACHE[name] = res
    return res


def _building_color(name: str, ns: str, path: str, is_glass: bool):
    if is_glass:
        for dk, rgb in rr.DYE_RGB.items():
            if dk in path:
                return rgb
        return (160, 208, 232)
    if name.startswith("mtr:platform"):
        return (206, 208, 212)
    if name.startswith("mtr:escalator"):
        return (136, 146, 160)
    if "metal_girder" in path:
        return (88, 96, 108)
    if "concrete" in path and ns == "urushi":
        return (176, 178, 182)
    if "smooth_stone" in path:
        return (168, 170, 174)
    if "polished_andesite" in path:
        return (148, 152, 156)
    if "polished_deepslate" in path or "deepslate_brick" in path or "deepslate_tile" in path:
        return (76, 80, 88)
    if "stone_brick" in path:
        return (132, 134, 138)
    if "quartz" in path:
        return (232, 228, 220)
    if "iron_bars" in path or "iron_block" in path:
        return (196, 202, 210)
    if "copper" in path:
        if "oxidized" in path:
            return (82, 162, 132)
        if "weathered" in path:
            return (108, 152, 110)
        return (192, 110, 80)
    if "copycat" in path:
        return (156, 160, 168)
    if "paver" in path or "asphalt" in path or "road" in path:
        return (72, 76, 84)
    return rr.block_color(name)


# ---------------------------------------------------------------------------
# Fast Selective Chunk NBT Parser
# ---------------------------------------------------------------------------
def parse_chunk_for_buildings(raw: bytes):
    pos = 0
    n = len(raw)

    def read_str():
        nonlocal pos
        ln = struct.unpack_from(">H", raw, pos)[0]
        pos += 2
        s = raw[pos:pos + ln].decode("utf-8", "replace")
        pos += ln
        return s

    def skip_payload(t):
        nonlocal pos
        if t == 1: pos += 1
        elif t == 2: pos += 2
        elif t == 3 or t == 5: pos += 4
        elif t == 4 or t == 6: pos += 8
        elif t == 7:
            ln = struct.unpack_from(">i", raw, pos)[0]; pos += 4 + ln
        elif t == 8:
            ln = struct.unpack_from(">H", raw, pos)[0]; pos += 2 + ln
        elif t == 9:
            et = raw[pos]; ln = struct.unpack_from(">i", raw, pos + 1)[0]; pos += 5
            if et in (1, 2, 3, 4, 5, 6):
                pos += ln * (0, 1, 2, 4, 8, 4, 8)[et]
            else:
                for _ in range(ln): skip_payload(et)
        elif t == 10:
            while True:
                ct = raw[pos]; pos += 1
                if ct == 0: break
                ln = struct.unpack_from(">H", raw, pos)[0]; pos += 2 + ln
                skip_payload(ct)
        elif t == 11:
            ln = struct.unpack_from(">i", raw, pos)[0]; pos += 4 + ln * 4
        elif t == 12:
            ln = struct.unpack_from(">i", raw, pos)[0]; pos += 4 + ln * 8

    def read_payload(t):
        nonlocal pos
        if t == 1: v = struct.unpack_from(">b", raw, pos)[0]; pos += 1; return v
        elif t == 2: v = struct.unpack_from(">h", raw, pos)[0]; pos += 2; return v
        elif t == 3: v = struct.unpack_from(">i", raw, pos)[0]; pos += 4; return v
        elif t == 4: v = struct.unpack_from(">q", raw, pos)[0]; pos += 8; return v
        elif t == 5: v = struct.unpack_from(">f", raw, pos)[0]; pos += 4; return v
        elif t == 6: v = struct.unpack_from(">d", raw, pos)[0]; pos += 8; return v
        elif t == 7:
            ln = struct.unpack_from(">i", raw, pos)[0]; pos += 4
            v = raw[pos:pos + ln]; pos += ln; return v
        elif t == 8: return read_str()
        elif t == 9:
            et = raw[pos]; ln = struct.unpack_from(">i", raw, pos + 1)[0]; pos += 5
            return [read_payload(et) for _ in range(ln)]
        elif t == 10:
            d = {}
            while True:
                ct = raw[pos]; pos += 1
                if ct == 0: break
                k = read_str()
                d[k] = read_payload(ct)
            return d
        elif t == 11:
            ln = struct.unpack_from(">i", raw, pos)[0]; pos += 4
            a = struct.unpack_from(f">{ln}i", raw, pos); pos += ln * 4; return a
        elif t == 12:
            ln = struct.unpack_from(">i", raw, pos)[0]; pos += 4
            a = struct.unpack_from(f">{ln}q", raw, pos); pos += ln * 8; return a

    if n < 3 or raw[0] != 10:
        return None
    pos = 1
    _ = read_str()
    xpos = zpos = 0
    status = ""
    inhabited = 0
    sections = None
    hm_ws = None
    struct_refs = None
    while pos < n:
        ct = raw[pos]; pos += 1
        if ct == 0: break
        k = read_str()
        if k == "xPos": xpos = read_payload(ct)
        elif k == "zPos": zpos = read_payload(ct)
        elif k == "Status": status = read_payload(ct)
        elif k == "InhabitedTime": inhabited = read_payload(ct)
        elif k == "sections": sections = read_payload(ct)
        elif k == "Heightmaps":
            hms = read_payload(ct)
            if isinstance(hms, dict):
                hm_ws = hms.get("WORLD_SURFACE") or hms.get("MOTION_BLOCKING")
        elif k == "structures":
            st = read_payload(ct)
            if isinstance(st, dict):
                refs = st.get("References") or st.get("references")
                if isinstance(refs, dict):
                    struct_refs = [sk for sk, sv in refs.items() if sv]
        else:
            skip_payload(ct)
    return xpos, zpos, status, inhabited, sections or [], hm_ws, struct_refs or []


def decode_min_surface(hm_longs):
    if not hm_longs or len(hm_longs) < 37:
        return 62
    min_y = 320
    idx = 0
    for val in hm_longs[:37]:
        u = val & 0xFFFFFFFFFFFFFFFF
        for _ in range(7):
            if idx >= 256:
                break
            h = (u & 0x1FF) - 64
            if h < min_y:
                min_y = h
            u >>= 9
            idx += 1
        if idx >= 256:
            break
    return min_y if min_y < 320 else 62


# ---------------------------------------------------------------------------
# 2D Greedy Mesher (per-slice rectangle merging across all 6 face directions)
# ---------------------------------------------------------------------------
def _greedy_merge_slice(cells: dict):
    """
    cells: dict[(u, v), key] where u, v are integer coords.
    Yields (u0, v0, w, h, key) merged rectangles (w, h <= 255).
    """
    if not cells:
        return
    # Process in sorted (v, u) order
    keys_sorted = sorted(cells.keys(), key=lambda p: (p[1], p[0]))
    visited = set()
    for u0, v0 in keys_sorted:
        if (u0, v0) in visited:
            continue
        val = cells[(u0, v0)]
        # Expand width along u
        w = 1
        while w < 255 and (u0 + w, v0) not in visited and cells.get((u0 + w, v0)) == val:
            w += 1
        # Expand height along v
        h = 1
        while h < 255:
            ok = True
            nv = v0 + h
            for du in range(w):
                pt = (u0 + du, nv)
                if pt in visited or cells.get(pt) != val:
                    ok = False
                    break
            if not ok:
                break
            h += 1
        for dv in range(h):
            nv = v0 + dv
            for du in range(w):
                visited.add((u0 + du, nv))
        yield (u0, v0, w, h, val)


def greedy_mesh_chunk(vox: dict, base_x: int, base_z: int, out_opaque: list, out_glass: list):
    """
    vox: dict[(lx, y, lz), (cls, r, g, b)] for one chunk (lx, lz in 0..15).
    Emits packed 12-byte quad tuples into out_opaque / out_glass.
    """
    # Slice maps per face:
    # face 0 (+Y): slice y, (u=lx, v=lz)
    # face 1 (-Y): slice y, (u=lx, v=lz)
    # face 2 (+X): slice lx, (u=lz, v=y)
    # face 3 (-X): slice lx, (u=lz, v=y)
    # face 4 (+Z): slice lz, (u=lx, v=y)
    # face 5 (-Z): slice lz, (u=lx, v=y)
    slices = [defaultdict(dict) for _ in range(6)]

    for (lx, y, lz), val in vox.items():
        cls = val[0]
        # +Y
        nb = vox.get((lx, y + 1, lz))
        if nb is None or (cls == 1 and nb[0] == 2):
            slices[0][y][(lx, lz)] = val
        # -Y
        nb = vox.get((lx, y - 1, lz))
        if nb is None or (cls == 1 and nb[0] == 2):
            slices[1][y][(lx, lz)] = val
        # +X
        nb = vox.get((lx + 1, y, lz))
        if nb is None or (cls == 1 and nb[0] == 2):
            slices[2][lx][(lz, y)] = val
        # -X
        nb = vox.get((lx - 1, y, lz))
        if nb is None or (cls == 1 and nb[0] == 2):
            slices[3][lx][(lz, y)] = val
        # +Z
        nb = vox.get((lx, y, lz + 1))
        if nb is None or (cls == 1 and nb[0] == 2):
            slices[4][lz][(lx, y)] = val
        # -Z
        nb = vox.get((lx, y, lz - 1))
        if nb is None or (cls == 1 and nb[0] == 2):
            slices[5][lz][(lx, y)] = val

    for face in range(6):
        smap = slices[face]
        for sc, cells in smap.items():
            for u0, v0, w, h, (cls, r, g, b) in _greedy_merge_slice(cells):
                if face <= 1:
                    x0 = base_x + u0
                    y0 = sc
                    z0 = base_z + v0
                elif face <= 3:
                    x0 = base_x + sc
                    y0 = v0
                    z0 = base_z + u0
                else:
                    x0 = base_x + u0
                    y0 = v0
                    z0 = base_z + sc
                rec = (x0, y0, z0, w, h, face, r, g, b)
                if cls == 2:
                    out_glass.append(rec)
                else:
                    out_opaque.append(rec)


# ---------------------------------------------------------------------------
# Protection / Priority Masks from overlay.json & FTB Chunks
# ---------------------------------------------------------------------------
def load_interest_masks(world_dir: str, overlay_path: str | None):
    station_chunks = {}  # (cx, cz) -> min_y
    rail_chunks = {}     # (cx, cz) -> min_y
    ftb_chunks = set()

    for sub in ("ftbchunks", os.path.join("data", "ftbchunks")):
        ftb_dir = os.path.join(world_dir, sub)
        if not os.path.isdir(ftb_dir):
            continue
        for p in sorted(glob.glob(os.path.join(ftb_dir, "*.snbt"))):
            try:
                txt = open(p, encoding="utf-8", errors="ignore").read()
            except OSError:
                continue
            om = re.search(r'"minecraft:overworld"\s*:\s*\[(.*?)\]', txt, re.S)
            if not om:
                continue
            for cm in re.finditer(r"x:\s*(-?\d+).*?z:\s*(-?\d+)", om.group(1)):
                cx, cz = int(cm.group(1)), int(cm.group(2))
                for dx in (-1, 0, 1):
                    for dz in (-1, 0, 1):
                        ftb_chunks.add((cx + dx, cz + dz))

    if overlay_path and os.path.isfile(overlay_path):
        ov = json.load(open(overlay_path, encoding="utf-8"))
        for pair in ov.get("ftbClaims", []):
            if len(pair) >= 2:
                cx, cz = int(pair[0]), int(pair[1])
                for dx in (-1, 0, 1):
                    for dz in (-1, 0, 1):
                        ftb_chunks.add((cx + dx, cz + dz))
        for st in ov.get("stations", []):
            sy = int(st.get("cy", 64) or 64)
            x1 = min(st.get("x1", st["cx"]), st.get("x2", st["cx"]))
            x2 = max(st.get("x1", st["cx"]), st.get("x2", st["cx"]))
            z1 = min(st.get("z1", st["cz"]), st.get("z2", st["cz"]))
            z2 = max(st.get("z1", st["cz"]), st.get("z2", st["cz"]))
            for cx in range((x1 >> 4) - 2, (x2 >> 4) + 3):
                for cz in range((z1 >> 4) - 2, (z2 >> 4) + 3):
                    prev = station_chunks.get((cx, cz))
                    station_chunks[(cx, cz)] = sy if prev is None else min(prev, sy)
        for st in ov.get("createStations", []):
            sy = int(st.get("cy", 64) or 64)
            scx, scz = int(st["cx"]) >> 4, int(st["cz"]) >> 4
            for dx in range(-2, 3):
                for dz in range(-2, 3):
                    k = (scx + dx, scz + dz)
                    prev = station_chunks.get(k)
                    station_chunks[k] = sy if prev is None else min(prev, sy)
        for key in ("mtrRails", "createRails"):
            for seg in ov.get(key, []):
                if len(seg) < 6:
                    continue
                x1, y1, z1, x2, y2, z2 = seg[0], seg[1], seg[2], seg[3], seg[4], seg[5]
                ry = int(min(y1, y2))
                dist = math.hypot(x2 - x1, z2 - z1)
                steps = max(1, int(math.ceil(dist / 12.0)))
                for s in range(steps + 1):
                    t = s / steps
                    bx = int(math.floor(x1 + (x2 - x1) * t)) >> 4
                    bz = int(math.floor(z1 + (z2 - z1) * t)) >> 4
                    for dx in (-1, 0, 1):
                        for dz in (-1, 0, 1):
                            k = (bx + dx, bz + dz)
                            prev = rail_chunks.get(k)
                            rail_chunks[k] = ry if prev is None else min(prev, ry)

    return station_chunks, rail_chunks, ftb_chunks


# ---------------------------------------------------------------------------
# Worker Process: Build One Region's 3D Building Mesh
# ---------------------------------------------------------------------------
_W_STATE = None


def _init_worker(state):
    global _W_STATE
    _W_STATE = state


def build_one_region(job):
    mca_path, rx, rz, out_dir = job
    st = _W_STATE
    station_chunks = st["station_chunks"]
    rail_chunks = st["rail_chunks"]
    ftb_chunks = st["ftb_chunks"]
    min_quads = st["min_quads"]

    if os.path.getsize(mca_path) < 8192:
        return (rx, rz, 0, 0, 0)
    data = open(mca_path, "rb").read()

    out_opaque = []
    out_glass = []
    built_chunks = 0

    # Load 64x64 pure-natural-ground heightmap if available (so tall roofs NEVER inflate y_floor!)
    nat_hm = None
    hm_p = os.path.join(out_dir, "hm", str(rx), f"{rz}.bin")
    if os.path.isfile(hm_p) and os.path.getsize(hm_p) == 8192:
        try:
            nat_hm = struct.unpack("<4096h", open(hm_p, "rb").read())
        except Exception:
            nat_hm = None

    for idx in range(1024):
        loc = struct.unpack_from(">I", data, idx * 4)[0]
        if loc == 0:
            continue
        off = (loc >> 8) * 4096
        if off + 5 > len(data) or data[off + 4] != 2:
            continue
        length = struct.unpack_from(">I", data, off)[0]
        if length <= 1 or off + 4 + length > len(data):
            continue
        try:
            raw = zlib.decompress(data[off + 5:off + 4 + length])
            parsed = parse_chunk_for_buildings(raw)
        except Exception:
            continue
        if not parsed:
            continue
        cx, cz, status, inhabited, sections, hm_ws, struct_refs = parsed
        if status not in ("minecraft:full", "full"):
            continue
        lcx = cx - rx * 32
        lcz = cz - rz * 32
        if not (0 <= lcx < 32 and 0 <= lcz < 32):
            continue

        k = (cx, cz)
        st_y = station_chunks.get(k)
        rl_y = rail_chunks.get(k)
        is_ftb = k in ftb_chunks
        is_important = (st_y is not None) or (rl_y is not None) or is_ftb

        # Skip unvisited wilderness chunks completely
        if not is_important and inhabited < 60:
            continue
        # Skip untouched vanilla worldgen structures (villages/towers/ruins) unless players spent real time or built nearby
        if not is_important and inhabited < 300 and any(r in VANILLA_WORLDGEN_STRUCTS for r in struct_refs):
            continue

        # Determine y_floor from pure natural ground (NOT building roof!) and take the LOWEST across all masks
        if nat_hm is not None:
            g0 = nat_hm[(lcz * 2) * 64 + (lcx * 2)]
            g1 = nat_hm[(lcz * 2) * 64 + (lcx * 2 + 1)]
            g2 = nat_hm[(lcz * 2 + 1) * 64 + (lcx * 2)]
            g3 = nat_hm[(lcz * 2 + 1) * 64 + (lcx * 2 + 1)]
            valid_g = [g for g in (g0, g1, g2, g3) if g > -500]
            nat_ground = min(valid_g) if valid_g else 62
        else:
            nat_ground = min(62, decode_min_surface(hm_ws))

        y_floor = nat_ground - 4
        if st_y is not None:
            y_floor = min(y_floor, st_y - 8)
        if rl_y is not None:
            y_floor = min(y_floor, max(-32, rl_y - 10))
        if is_ftb:
            y_floor = min(y_floor, 20)

        vox = {}
        for s in sections:
            sy = s.get("Y")
            if sy is None:
                continue
            sec_top = sy * 16 + 15
            if sec_top < y_floor:
                continue
            bs = s.get("block_states")
            if not bs:
                continue
            pal = bs.get("palette")
            if not pal:
                continue

            pal_cls = [classify_block(p.get("Name", "")) for p in pal]
            if not any(c[0] != 0 for c in pal_cls):
                continue

            y_base = sy * 16
            if len(pal) == 1:
                c0 = pal_cls[0]
                if c0[0] != 0:
                    for ly in range(16):
                        wy = y_base + ly
                        if wy < y_floor:
                            continue
                        for lz in range(16):
                            for lx in range(16):
                                vox[(lx, wy, lz)] = c0
                continue

            longs = bs.get("data")
            if not longs:
                continue
            bits = max(4, (len(pal) - 1).bit_length())
            per_long = 64 // bits
            mask = (1 << bits) - 1
            n_longs = len(longs)

            # Fast scan: skip entire local Y layer below y_floor
            ly_start = max(0, y_floor - y_base)
            for ly in range(ly_start, 16):
                wy = y_base + ly
                row_base = ly << 8
                for lz in range(16):
                    z_base = row_base | (lz << 4)
                    for lx in range(16):
                        bidx = z_base | lx
                        li = bidx // per_long
                        if li >= n_longs:
                            break
                        pi = (longs[li] >> ((bidx % per_long) * bits)) & mask
                        if pi < len(pal_cls):
                            c = pal_cls[pi]
                            if c[0] != 0:
                                vox[(lx, wy, lz)] = c

        if len(vox) < 6:
            continue
        built_chunks += 1
        greedy_mesh_chunk(vox, lcx * 16, lcz * 16, out_opaque, out_glass)

    total_quads = len(out_opaque) + len(out_glass)
    dst_path = os.path.join(out_dir, "bldg", str(rx), f"{rz}.bin")
    if total_quads < min_quads:
        if os.path.exists(dst_path):
            try:
                os.unlink(dst_path)
            except OSError:
                pass
        return (rx, rz, 0, 0, 0)

    buf = bytearray(16 + total_quads * 12)
    struct.pack_into("<4sHHII", buf, 0, b"BLDG", 1, 0, len(out_opaque), len(out_glass))
    off_b = 16
    pack_quad = struct.Struct("<HhHBBBBBB").pack_into
    for q in out_opaque:
        pack_quad(buf, off_b, *q)
        off_b += 12
    for q in out_glass:
        pack_quad(buf, off_b, *q)
        off_b += 12

    gz_bytes = gzip.compress(bytes(buf), compresslevel=6)
    os.makedirs(os.path.dirname(dst_path), exist_ok=True)
    tmp = dst_path + ".tmp"
    with open(tmp, "wb") as f:
        f.write(gz_bytes)
    os.replace(tmp, dst_path)
    return (rx, rz, total_quads, len(gz_bytes), built_chunks)


def _compute_region_mask_hashes(station_chunks, rail_chunks, ftb_chunks):
    """Bucket interest masks by region (rx, rz) and compute a deterministic hash per touched region."""
    by_reg = defaultdict(list)
    all_keys = set(station_chunks.keys()) | set(rail_chunks.keys()) | set(ftb_chunks)
    for cx, cz in all_keys:
        rx, rz = cx >> 5, cz >> 5
        by_reg[(rx, rz)].append((
            cx - (rx << 5),
            cz - (rz << 5),
            station_chunks.get((cx, cz)),
            rail_chunks.get((cx, cz)),
            1 if (cx, cz) in ftb_chunks else 0,
        ))
    hashes = {}
    for rk, items in by_reg.items():
        items.sort()
        h = hashlib.sha256(json.dumps(items, separators=(",", ":")).encode("ascii")).hexdigest()[:16]
        hashes[rk] = h
    return hashes


def _region_sig(mca_path, hm_path, mask_hash, min_quads):
    st = os.stat(mca_path)
    hm_mtime_ns = 0
    hm_size = 0
    try:
        hst = os.stat(hm_path)
        hm_mtime_ns = hst.st_mtime_ns
        hm_size = hst.st_size
    except OSError:
        pass
    return {
        "v": BLDG_ALGO_VER,
        "minQuads": min_quads,
        "mcaMtimeNs": st.st_mtime_ns,
        "mcaSize": st.st_size,
        "hmMtimeNs": hm_mtime_ns,
        "hmSize": hm_size,
        "maskHash": mask_hash,
    }


def _load_json_safe(p):
    if not os.path.isfile(p):
        return None
    try:
        with open(p, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


def main():
    ap = argparse.ArgumentParser(description="Build 3D greedy-meshed artificial building/viaduct layers (incremental)")
    ap.add_argument("--world", required=True)
    ap.add_argument("--overlay", default="")
    ap.add_argument("--cache", default="", help="Cache directory for incremental state (bldg_state.json)")
    ap.add_argument("--output", required=True)
    ap.add_argument("--box", default="", help="Optional rx0,rx1,rz0,rz1 region filter")
    ap.add_argument("--min-quads", type=int, default=16, help="Minimum quads in a region to emit a mesh file")
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--force", action="store_true", help="Force full rebuild ignoring incremental cache")
    args = ap.parse_args()

    t0 = time.monotonic()
    overlay_path = args.overlay or os.path.join(args.output, "data", "overlay.json")
    station_chunks, rail_chunks, ftb_chunks = load_interest_masks(args.world, overlay_path)
    mask_hashes = _compute_region_mask_hashes(station_chunks, rail_chunks, ftb_chunks)
    print(f"[build_buildings] Interest masks: stations={len(station_chunks)} chunks, rails={len(rail_chunks)} chunks, ftb={len(ftb_chunks)} chunks ({time.monotonic() - t0:.2f}s)")

    box = None
    if args.box:
        parts = [int(x) for x in args.box.split(",")]
        if len(parts) == 4:
            box = tuple(parts)

    bldg_dir = os.path.join(args.output, "bldg")
    os.makedirs(bldg_dir, exist_ok=True)
    cache_dir = args.cache or os.path.join(os.path.dirname(os.path.abspath(args.output)), ".cache")
    os.makedirs(cache_dir, exist_ok=True)
    state_path = os.path.join(cache_dir, "bldg_state.json")
    prev_raw = _load_json_safe(state_path)
    prev_regions = prev_raw.get("regions", {}) if isinstance(prev_raw, dict) and prev_raw.get("version") == BLDG_ALGO_VER else {}

    region_dir = os.path.join(args.world, "region")
    all_mca_coords = set()
    pending_jobs = []
    next_state = dict(prev_regions) if box else {}
    regions_with_bldg = set()
    skipped_count = 0
    tot_quads = 0
    tot_bytes = 0
    tot_chunks = 0

    for p in sorted(glob.glob(os.path.join(region_dir, "r.*.*.mca"))):
        m = re.match(r"r\.(-?\d+)\.(-?\d+)\.mca$", os.path.basename(p))
        if not m:
            continue
        rx, rz = int(m.group(1)), int(m.group(2))
        all_mca_coords.add((rx, rz))
        if box and not (box[0] <= rx <= box[1] and box[2] <= rz <= box[3]):
            continue

        rkey = f"{rx},{rz}"
        hm_p = os.path.join(args.output, "hm", str(rx), f"{rz}.bin")
        sig = _region_sig(p, hm_p, mask_hashes.get((rx, rz), ""), args.min_quads)
        dst_p = os.path.join(bldg_dir, str(rx), f"{rz}.bin")
        prev = prev_regions.get(rkey)

        can_skip = False
        if not args.force and isinstance(prev, dict) and prev.get("sig") == sig:
            if prev.get("emitted"):
                try:
                    can_skip = os.path.getsize(dst_p) >= 16
                except OSError:
                    can_skip = False
            else:
                can_skip = not os.path.exists(dst_p)

        if can_skip:
            skipped_count += 1
            next_state[rkey] = prev
            if prev.get("emitted"):
                regions_with_bldg.add((rx, rz))
        else:
            pending_jobs.append((p, rx, rz, args.output, sig))

    # Remove stale .bin files for deleted .mca regions (full run only)
    removed_count = 0
    if not box:
        for rx_d in os.listdir(bldg_dir):
            rx_p = os.path.join(bldg_dir, rx_d)
            if not os.path.isdir(rx_p):
                continue
            try:
                rx_i = int(rx_d)
            except ValueError:
                continue
            for fn in os.listdir(rx_p):
                if not fn.endswith(".bin"):
                    continue
                try:
                    rz_i = int(fn[:-4])
                except ValueError:
                    continue
                if (rx_i, rz_i) not in all_mca_coords:
                    try:
                        os.unlink(os.path.join(rx_p, fn))
                        removed_count += 1
                    except OSError:
                        pass

    print(f"[build_buildings] Regions: rebuild={len(pending_jobs)}, skipped={skipped_count}, removed={removed_count} (workers={args.workers})", flush=True)

    if pending_jobs:
        w_state = {
            "station_chunks": station_chunks,
            "rail_chunks": rail_chunks,
            "ftb_chunks": ftb_chunks,
            "min_quads": args.min_quads,
        }
        sig_by_coord = {(rx, rz): sig for (_, rx, rz, _, sig) in pending_jobs}
        worker_jobs = [(p, rx, rz, out_d) for (p, rx, rz, out_d, _) in pending_jobs]
        with mp.Pool(processes=args.workers, initializer=_init_worker, initargs=(w_state,)) as pool:
            for i, (rx, rz, nq, nb, nc) in enumerate(pool.imap_unordered(build_one_region, worker_jobs, chunksize=2), 1):
                rkey = f"{rx},{rz}"
                emitted = nq > 0
                next_state[rkey] = {
                    "sig": sig_by_coord[(rx, rz)],
                    "emitted": emitted,
                    "quads": nq,
                    "bytes": nb,
                    "chunks": nc,
                }
                if emitted:
                    regions_with_bldg.add((rx, rz))
                    tot_quads += nq
                    tot_bytes += nb
                    tot_chunks += nc
                if len(worker_jobs) >= 100 and (i % 200 == 0 or i == len(worker_jobs)):
                    print(f"[build_buildings]   progress: {i}/{len(worker_jobs)} ({time.monotonic() - t0:.1f}s) | emitted={len(regions_with_bldg)} regions, {tot_quads:,} quads, {tot_bytes/1048576:.2f} MiB", flush=True)

    # If partial (--box), merge with existing bldg/*.bin regions outside the box
    all_emitted = set(regions_with_bldg)
    if box:
        for rx_d in os.listdir(bldg_dir):
            rx_p = os.path.join(bldg_dir, rx_d)
            if not os.path.isdir(rx_p):
                continue
            try:
                rx_i = int(rx_d)
            except ValueError:
                continue
            for fn in os.listdir(rx_p):
                if fn.endswith(".bin"):
                    try:
                        rz_i = int(fn[:-4])
                        if not (box[0] <= rx_i <= box[1] and box[2] <= rz_i <= box[3]):
                            all_emitted.add((rx_i, rz_i))
                    except ValueError:
                        pass

    flat_regions = []
    for rx, rz in sorted(all_emitted):
        flat_regions.extend([rx, rz])

    idx_path = os.path.join(bldg_dir, "index.json")
    prev_idx = _load_json_safe(idx_path) or {}
    prev_text = None
    if os.path.isfile(idx_path):
        try:
            prev_text = open(idx_path, encoding="utf-8").read()
        except Exception:
            prev_text = None
    # Deterministic totals (never per-run rebuild counters) so an unchanged
    # building set keeps byte-identical index.json and therefore the same
    # manifest content version.
    total_quads = 0
    total_bytes = 0
    total_chunks = 0
    for rx, rz in all_emitted:
        st = next_state.get(f"{rx},{rz}") or {}
        total_quads += int(st.get("quads", 0) or 0)
        total_bytes += int(st.get("bytes", 0) or 0)
        total_chunks += int(st.get("chunks", 0) or 0)
    now_str = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    prev_generated = prev_idx.get("generatedAt") if isinstance(prev_idx.get("generatedAt"), str) else None
    idx_obj = {
        "version": 1,
        "generatedAt": prev_generated or now_str,
        "regions": flat_regions,
        "stats": {
            "regions": len(all_emitted),
            "quads": total_quads,
            "bytes": total_bytes,
            "chunks": total_chunks,
        },
    }
    if "hasGround" in prev_idx:
        idx_obj["hasGround"] = bool(prev_idx["hasGround"])

    serialized = json.dumps(idx_obj)
    if serialized != prev_text:
        if prev_generated:
            idx_obj["generatedAt"] = now_str
            serialized = json.dumps(idx_obj)
        with open(idx_path + ".tmp", "w", encoding="utf-8") as f:
            f.write(serialized)
        os.replace(idx_path + ".tmp", idx_path)

    # Save incremental state atomically ONLY after bldg/index.json is committed
    state_obj = {
        "version": BLDG_ALGO_VER,
        "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "regions": next_state,
    }
    with open(state_path + ".tmp", "w", encoding="utf-8") as f:
        json.dump(state_obj, f)
    os.replace(state_path + ".tmp", state_path)

    print(f"[build_buildings] Done in {time.monotonic() - t0:.2f}s! Active={len(all_emitted)} regions (rebuilt={len(pending_jobs)}, skipped={skipped_count}, removed={removed_count}, {tot_quads:,} quads, {tot_bytes/1048576:.2f} MiB)")


if __name__ == "__main__":
    main()
