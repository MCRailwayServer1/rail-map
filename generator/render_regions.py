#!/usr/bin/env python3
"""Incremental 8-core Minecraft 1.20.1 Overworld terrain renderer.

Reads .mca region files, checks (mtime_ns, size) against cache state, and renders
only changed regions into 512x512 RGBA PNGs plus 64x64 int16 surface heightmaps.
"""
import argparse
import glob
import json
import multiprocessing as mp
import os
import re
import struct
import time
import zlib

EXACT_COLORS = {
    "minecraft:grass_block": (118, 168, 76),
    "minecraft:dirt": (134, 96, 67),
    "minecraft:coarse_dirt": (119, 85, 59),
    "minecraft:rooted_dirt": (134, 96, 67),
    "minecraft:podzol": (106, 82, 48),
    "minecraft:mycelium": (111, 99, 105),
    "minecraft:farmland": (115, 78, 49),
    "minecraft:dirt_path": (152, 126, 79),
    "minecraft:mud": (60, 57, 61),
    "minecraft:sand": (219, 207, 163),
    "minecraft:red_sand": (189, 102, 45),
    "minecraft:sandstone": (216, 203, 155),
    "minecraft:gravel": (131, 127, 126),
    "minecraft:clay": (158, 164, 176),
    "minecraft:stone": (125, 125, 125),
    "minecraft:cobblestone": (118, 118, 118),
    "minecraft:mossy_cobblestone": (106, 118, 96),
    "minecraft:smooth_stone": (158, 158, 158),
    "minecraft:stone_bricks": (122, 122, 122),
    "minecraft:deepslate": (80, 80, 84),
    "minecraft:andesite": (136, 136, 137),
    "minecraft:diorite": (188, 188, 190),
    "minecraft:granite": (149, 103, 86),
    "minecraft:calcite": (223, 224, 220),
    "minecraft:tuff": (108, 109, 102),
    "minecraft:dripstone_block": (134, 107, 92),
    "minecraft:bedrock": (56, 56, 56),
    "minecraft:snow": (240, 245, 247),
    "minecraft:snow_block": (244, 249, 250),
    "minecraft:powder_snow": (242, 247, 250),
    "minecraft:ice": (145, 183, 253),
    "minecraft:packed_ice": (141, 180, 250),
    "minecraft:blue_ice": (116, 167, 253),
    "minecraft:water": (45, 95, 175),
    "minecraft:lava": (224, 92, 24),
    "minecraft:oak_leaves": (74, 122, 49),
    "minecraft:birch_leaves": (92, 130, 68),
    "minecraft:spruce_leaves": (54, 88, 56),
    "minecraft:jungle_leaves": (60, 128, 38),
    "minecraft:acacia_leaves": (108, 132, 48),
    "minecraft:dark_oak_leaves": (62, 104, 42),
    "minecraft:mangrove_leaves": (78, 118, 48),
    "minecraft:cherry_leaves": (236, 168, 194),
    "minecraft:azalea_leaves": (92, 128, 54),
    "minecraft:flowering_azalea_leaves": (116, 126, 74),
    "minecraft:oak_planks": (162, 130, 78),
    "minecraft:spruce_planks": (114, 84, 48),
    "minecraft:birch_planks": (192, 175, 121),
    "minecraft:dark_oak_planks": (66, 43, 20),
    "minecraft:oak_log": (109, 85, 50),
    "minecraft:spruce_log": (58, 37, 16),
    "minecraft:birch_log": (216, 215, 210),
    "minecraft:dark_oak_log": (60, 46, 26),
    "minecraft:bricks": (150, 97, 83),
    "minecraft:terracotta": (152, 94, 67),
    "minecraft:white_concrete": (207, 213, 214),
    "minecraft:light_gray_concrete": (125, 125, 115),
    "minecraft:gray_concrete": (55, 58, 62),
    "minecraft:black_concrete": (24, 26, 31),
    "minecraft:red_concrete": (142, 33, 33),
    "minecraft:blue_concrete": (45, 47, 143),
    "minecraft:yellow_concrete": (240, 175, 21),
    "minecraft:green_concrete": (73, 91, 36),
    "minecraft:orange_concrete": (224, 97, 1),
    "minecraft:cyan_concrete": (21, 119, 136),
    "minecraft:light_blue_concrete": (36, 137, 199),
    "minecraft:iron_block": (220, 220, 220),
    "minecraft:gold_block": (246, 208, 61),
    "minecraft:copper_block": (192, 107, 79),
    "minecraft:quartz_block": (235, 229, 222),
    "minecraft:smooth_quartz": (235, 229, 222),
    "minecraft:obsidian": (22, 18, 34),
    "minecraft:moss_block": (89, 118, 45),
    "minecraft:moss_carpet": (89, 118, 45),
    "minecraft:sugar_cane": (132, 172, 82),
    "minecraft:bamboo": (108, 152, 52),
    "minecraft:wheat": (186, 164, 72),
    "minecraft:rail": (150, 140, 126),
    "minecraft:powered_rail": (175, 130, 80),
}

SKIP_BLOCKS = {
    "minecraft:air", "minecraft:cave_air", "minecraft:void_air",
    "minecraft:barrier", "minecraft:light", "minecraft:structure_void",
    "minecraft:grass", "minecraft:tall_grass", "minecraft:fern", "minecraft:large_fern",
    "minecraft:dandelion", "minecraft:poppy", "minecraft:blue_orchid", "minecraft:allium",
    "minecraft:azure_bluet", "minecraft:oxeye_daisy", "minecraft:cornflower", "minecraft:lily_of_the_valley",
    "minecraft:red_tulip", "minecraft:orange_tulip", "minecraft:white_tulip", "minecraft:pink_tulip",
    "minecraft:sunflower", "minecraft:lilac", "minecraft:rose_bush", "minecraft:peony",
    "minecraft:dead_bush", "minecraft:brown_mushroom", "minecraft:red_mushroom",
    "minecraft:vine", "minecraft:glow_lichen", "minecraft:torch", "minecraft:wall_torch",
    "minecraft:string", "minecraft:tripwire", "minecraft:cobweb",
    "minecraft:seagrass", "minecraft:tall_seagrass", "minecraft:kelp", "minecraft:kelp_plant",
}

WATER_BLOCKS = {"minecraft:water", "minecraft:bubble_column"}

NATURAL_GROUND_EXACT = frozenset({
    "minecraft:grass_block", "minecraft:dirt", "minecraft:coarse_dirt",
    "minecraft:rooted_dirt", "minecraft:podzol", "minecraft:mycelium",
    "minecraft:farmland", "minecraft:dirt_path", "minecraft:mud",
    "minecraft:muddy_mangrove_roots", "minecraft:sand", "minecraft:red_sand",
    "minecraft:sandstone", "minecraft:red_sandstone", "minecraft:gravel",
    "minecraft:clay", "minecraft:stone", "minecraft:deepslate",
    "minecraft:granite", "minecraft:diorite", "minecraft:andesite",
    "minecraft:tuff", "minecraft:calcite", "minecraft:smooth_basalt",
    "minecraft:basalt", "minecraft:dripstone_block", "minecraft:bedrock",
    "minecraft:snow", "minecraft:snow_block", "minecraft:powder_snow",
    "minecraft:ice", "minecraft:packed_ice", "minecraft:blue_ice",
    "minecraft:water", "minecraft:lava", "minecraft:bubble_column",
    "minecraft:moss_block", "minecraft:terracotta",
    "minecraft:white_terracotta", "minecraft:orange_terracotta",
    "minecraft:yellow_terracotta", "minecraft:light_gray_terracotta",
    "minecraft:brown_terracotta", "minecraft:red_terracotta",
    "create:limestone", "create:asurine", "create:ochrum",
    "create:veridium", "create:scoria", "create:crimsite",
    "projectred_exploration:marble",
    "railcraft:quarried_stone", "railcraft:abyssal_stone",
    "powah:dry_ice", "pneumaticcraft:oil",
})

_NAT_GROUND_CACHE = {}


def is_natural_ground(name: str) -> bool:
    hit = _NAT_GROUND_CACHE.get(name)
    if hit is not None:
        return hit
    if name in NATURAL_GROUND_EXACT:
        res = True
    else:
        path = name.split(":", 1)[-1]
        res = path.endswith("_ore") or "_ore_" in path or path.startswith("ore_")
    _NAT_GROUND_CACHE[name] = res
    return res

DYE_RGB = {
    "white": (228, 232, 234), "light_gray": (150, 152, 150), "gray": (78, 82, 88),
    "black": (34, 36, 42), "brown": (118, 78, 50), "red": (162, 46, 42),
    "orange": (224, 112, 30), "yellow": (236, 196, 48), "lime": (114, 184, 38),
    "green": (78, 108, 44), "cyan": (34, 134, 146), "light_blue": (66, 158, 212),
    "blue": (52, 68, 162), "purple": (124, 54, 174), "magenta": (184, 68, 166),
    "pink": (228, 136, 168),
}

_COLOR_CACHE = {}


def block_color(name: str):
    c = _COLOR_CACHE.get(name)
    if c is not None:
        return c
    c = _compute_block_color(name)
    _COLOR_CACHE[name] = c
    return c


def _compute_block_color(name: str):
    c = EXACT_COLORS.get(name)
    if c is not None:
        return c
    path = name.split(":", 1)[-1]
    if "leaves" in path or "foliage" in path:
        if "sakura" in path or "cherry" in path:
            return (236, 168, 194)
        return (72, 118, 52)
    if "log" in path or "wood" in path or "bark" in path:
        return (112, 84, 52)
    if "plank" in path or "fence" in path or ("stairs" in path and "oak" in path):
        return (156, 124, 78)
    if "water" in path:
        return (45, 95, 175)
    if "oil" in path:
        return (26, 26, 30)
    if "glass" in path or "pane" in path:
        return (165, 196, 212)
    if "asphalt" in path or "road" in path or "bitumen" in path or "tarmac" in path:
        return (56, 58, 64)
    if "rail" in path or "track" in path or "girder" in path:
        return (138, 142, 150)
    if any(k in path for k in ("concrete", "wool", "carpet", "terracotta", "glazed")):
        for dk, rgb in DYE_RGB.items():
            if path.startswith(dk + "_") or ("_" + dk + "_") in path:
                return rgb
        return (156, 102, 74)
    if "brick" in path or "tile" in path or "roof" in path:
        if "deepslate" in path or "black" in path or "dark" in path:
            return (74, 76, 84)
        if "stone" in path or "andesite" in path:
            return (132, 134, 138)
        return (152, 104, 88)
    if "sand" in path:
        return (214, 200, 154)
    if any(k in path for k in ("stone", "cobble", "slate", "basalt")):
        return (126, 128, 132)
    if any(k in path for k in ("iron", "steel", "metal", "aluminum", "silver")):
        return (176, 182, 190)
    if any(k in path for k in ("copper", "brass", "bronze")):
        return (184, 122, 78)
    if any(k in path for k in ("grass", "moss", "crop", "plant")):
        return (108, 154, 68)
    if "snow" in path or "ice" in path:
        return (230, 240, 248)
    if name.startswith(("mtr:", "jsblock:", "msd:", "modernjapancity:")):
        return (166, 174, 186)
    if name.startswith(("create:", "copycats:", "framedblocks:")):
        return (152, 148, 140)
    return (142, 142, 148)


def parse_chunk_surface(raw: bytes):
    pos = 0
    n = len(raw)

    def read_str():
        nonlocal pos
        ln = struct.unpack_from(">H", raw, pos)[0]
        pos += 2
        s = raw[pos : pos + ln].decode("utf-8", "replace")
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
            if et == 1: pos += ln
            elif et == 2: pos += ln * 2
            elif et in (3, 5): pos += ln * 4
            elif et in (4, 6): pos += ln * 8
            else:
                for _ in range(ln):
                    skip_payload(et)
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
        elif t == 7: ln = struct.unpack_from(">i", raw, pos)[0]; pos += 4; b = raw[pos:pos+ln]; pos += ln; return b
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

    assert raw[0] == 10
    pos = 1
    _ = read_str()
    xpos = zpos = 0
    sections = None
    hm_ws = None
    while pos < n:
        ct = raw[pos]; pos += 1
        if ct == 0: break
        k = read_str()
        if k == "xPos": xpos = read_payload(ct)
        elif k == "zPos": zpos = read_payload(ct)
        elif k == "sections": sections = read_payload(ct)
        elif k == "Heightmaps":
            hms = read_payload(ct)
            hm_ws = hms.get("WORLD_SURFACE")
        else:
            skip_payload(ct)
    return xpos, zpos, sections or [], hm_ws


def write_png_rgba(path: str, width: int, height: int, rgba: bytearray):
    def chunk(tag: bytes, data: bytes):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
    stride = width * 4
    raw_lines = bytearray()
    for y in range(height):
        raw_lines.append(0)
        raw_lines.extend(rgba[y * stride : (y + 1) * stride])
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    idat = zlib.compress(bytes(raw_lines), level=4)
    tmp = path + ".tmp"
    with open(tmp, "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n")
        f.write(chunk(b"IHDR", ihdr))
        f.write(chunk(b"IDAT", idat))
        f.write(chunk(b"IEND", b""))
    os.replace(tmp, path)


def render_one(args):
    mca_path, rx, rz, png_dir, hm_dir, hm_only, dist_hm_dir = args
    if os.path.getsize(mca_path) < 8192:
        return None
    data = open(mca_path, "rb").read()

    base_r = None if hm_only else bytearray(512 * 512)
    base_g = None if hm_only else bytearray(512 * 512)
    base_b = None if hm_only else bytearray(512 * 512)
    present = None if hm_only else bytearray(512 * 512)
    heights = None if hm_only else ([-999] * (512 * 512))
    water_depth = None if hm_only else bytearray(512 * 512)
    nat_hm = [-999] * (64 * 64)

    chunk_cnt = 0
    for idx in range(1024):
        loc = struct.unpack_from(">I", data, idx * 4)[0]
        if loc == 0:
            continue
        off = (loc >> 8) * 4096
        if off + 5 > len(data) or data[off + 4] != 2:
            continue
        length = struct.unpack_from(">I", data, off)[0]
        try:
            raw = zlib.decompress(data[off + 5 : off + 4 + length])
            cx, cz, sections, hm_ws = parse_chunk_surface(raw)
        except Exception:
            continue
        chunk_cnt += 1
        lcx = cx - rx * 32
        lcz = cz - rz * 32
        if not (0 <= lcx < 32 and 0 <= lcz < 32):
            continue

        sec_info = []
        for s in sections:
            bs = s.get("block_states")
            if not bs:
                continue
            pal = bs.get("palette")
            if not pal:
                continue
            names = [p["Name"] for p in pal]
            if len(names) == 1 and names[0] in SKIP_BLOCKS:
                continue
            longs = bs.get("data")
            bits = max(4, (len(names) - 1).bit_length()) if len(names) > 1 else 0
            per_long = (64 // bits) if bits else 0
            mask = ((1 << bits) - 1) if bits else 0
            cls = []
            cols = []
            nat = []
            for nm in names:
                nat.append(is_natural_ground(nm))
                if nm in SKIP_BLOCKS:
                    cls.append(0); cols.append((0, 0, 0))
                elif nm in WATER_BLOCKS:
                    cls.append(1); cols.append((45, 95, 175))
                else:
                    cls.append(2); cols.append(block_color(nm))
            sec_info.append((s.get("Y", 0), names, longs, bits, per_long, mask, cls, cols, nat))
        sec_info.sort(key=lambda x: x[0], reverse=True)

        ws_vals = None
        if hm_ws:
            ws_vals = []
            for lv in hm_ws:
                u = lv & 0xFFFFFFFFFFFFFFFF
                for _ in range(7):
                    if len(ws_vals) >= 256:
                        break
                    ws_vals.append((u & 0x1FF) - 64)
                    u >>= 9
                if len(ws_vals) >= 256:
                    break

        # Sample pure natural ground height at the 2x2 grid points per chunk (4, 12) for 64x64 3D terrain mesh
        # Ignoring artificial buildings/viaducts/roofs/trees prevents sloped terrain tents around 3D buildings!
        for gz_sub, lz_s in ((0, 4), (1, 12)):
            gz = lcz * 2 + gz_sub
            for gx_sub, lx_s in ((0, 4), (1, 12)):
                gx = lcx * 2 + gx_sub
                col_i = (lz_s << 4) | lx_s
                max_y = ws_vals[col_i] + 1 if ws_vals else 319
                nat_y = -999
                fallback_y = -999
                for sy, names, longs, bits, per_long, mask, cls, cols, nat in sec_info:
                    sec_bot = sy * 16
                    if sec_bot > max_y:
                        continue
                    top_ly = min(15, max_y - sec_bot)
                    if len(names) == 1 or not longs:
                        if nat[0]:
                            nat_y = sec_bot + top_ly
                            break
                        if fallback_y == -999 and cls[0] != 0:
                            fallback_y = sec_bot + top_ly
                        continue
                    for ly in range(top_ly, -1, -1):
                        bidx = (ly << 8) | col_i
                        pi = ((longs[bidx // per_long] & 0xFFFFFFFFFFFFFFFF) >> ((bidx % per_long) * bits)) & mask
                        if nat[pi]:
                            nat_y = sec_bot + ly
                            break
                        if fallback_y == -999 and cls[pi] != 0:
                            fallback_y = sec_bot + ly
                    if nat_y != -999:
                        break
                nat_hm[gz * 64 + gx] = nat_y if nat_y != -999 else fallback_y

        if hm_only:
            continue

        bx0 = lcx * 16
        bz0 = lcz * 16
        for lz in range(16):
            row_off = (bz0 + lz) * 512 + bx0
            lz4 = lz << 4
            for lx in range(16):
                col_i = lz4 | lx
                pidx_out = row_off + lx
                present[pidx_out] = 1
                max_y = ws_vals[col_i] + 1 if ws_vals else 319

                w_top = -999
                found_solid = False
                for sy, names, longs, bits, per_long, mask, cls, cols, _nat in sec_info:
                    sec_bot = sy * 16
                    if sec_bot > max_y:
                        continue
                    top_ly = min(15, max_y - sec_bot)
                    if len(names) == 1 or not longs:
                        c0 = cls[0]
                        if c0 == 0:
                            continue
                        if c0 == 1:
                            if w_top == -999:
                                w_top = sec_bot + top_ly
                            continue
                        y = sec_bot + top_ly
                        r, g, b = cols[0]
                        if w_top != -999:
                            d = min(32, max(1, w_top - y))
                            water_depth[pidx_out] = d
                            t = min(0.88, 0.35 + d * 0.032)
                            wr = int(28 + (1.0 - t) * 40)
                            wg = int(74 + (1.0 - t) * 75)
                            wb = int(148 + (1.0 - t) * 65)
                            base_r[pidx_out] = int(r * (1 - t) + wr * t)
                            base_g[pidx_out] = int(g * (1 - t) + wg * t)
                            base_b[pidx_out] = int(b * (1 - t) + wb * t)
                            heights[pidx_out] = w_top
                        else:
                            base_r[pidx_out] = r; base_g[pidx_out] = g; base_b[pidx_out] = b
                            heights[pidx_out] = y
                        found_solid = True
                        break

                    for ly in range(top_ly, -1, -1):
                        bidx = (ly << 8) | col_i
                        pi = ((longs[bidx // per_long] & 0xFFFFFFFFFFFFFFFF) >> ((bidx % per_long) * bits)) & mask
                        c_type = cls[pi]
                        if c_type == 0:
                            continue
                        if c_type == 1:
                            if w_top == -999:
                                w_top = sec_bot + ly
                            continue
                        y = sec_bot + ly
                        r, g, b = cols[pi]
                        if w_top != -999:
                            d = min(32, max(1, w_top - y))
                            water_depth[pidx_out] = d
                            t = min(0.88, 0.35 + d * 0.032)
                            wr = int(28 + (1.0 - t) * 40)
                            wg = int(74 + (1.0 - t) * 75)
                            wb = int(148 + (1.0 - t) * 65)
                            base_r[pidx_out] = int(r * (1 - t) + wr * t)
                            base_g[pidx_out] = int(g * (1 - t) + wg * t)
                            base_b[pidx_out] = int(b * (1 - t) + wb * t)
                            heights[pidx_out] = w_top
                        else:
                            base_r[pidx_out] = r; base_g[pidx_out] = g; base_b[pidx_out] = b
                            heights[pidx_out] = y
                        found_solid = True
                        break
                    if found_solid:
                        break
                if not found_solid and w_top != -999:
                    base_r[pidx_out] = 28; base_g[pidx_out] = 74; base_b[pidx_out] = 148
                    heights[pidx_out] = w_top

    if chunk_cnt == 0:
        return None

    if not hm_only:
        rgba = bytearray(512 * 512 * 4)
        for z in range(512):
            z512 = z * 512
            zn = (z - 1 if z > 0 else 0) * 512
            for x in range(512):
                i = z512 + x
                if not present[i]:
                    continue
                h = heights[i]
                if h == -999:
                    continue
                if water_depth[i] > 0:
                    shade = 1.0
                else:
                    hn = heights[zn + x]
                    hw = heights[z512 + (x - 1 if x > 0 else 0)]
                    dn = (h - hn) if hn != -999 else 0
                    dw = (h - hw) if hw != -999 else 0
                    slope = dn * 0.7 + dw * 0.3
                    shade = 1.0 + max(-0.28, min(0.24, slope * 0.075))
                o = i * 4
                rgba[o] = min(255, max(0, int(base_r[i] * shade)))
                rgba[o + 1] = min(255, max(0, int(base_g[i] * shade)))
                rgba[o + 2] = min(255, max(0, int(base_b[i] * shade)))
                rgba[o + 3] = 255

        write_png_rgba(os.path.join(png_dir, f"r.{rx}.{rz}.png"), 512, 512, rgba)

    # Save 64x64 int16 natural-ground heightmap (8 KB) for 3D terrain mesh & MTR rail depth classification
    hm_bytes = struct.pack("<4096h", *nat_hm)
    hm_path = os.path.join(hm_dir, f"r.{rx}.{rz}.bin")
    with open(hm_path + ".tmp", "wb") as f:
        f.write(hm_bytes)
    os.replace(hm_path + ".tmp", hm_path)
    if dist_hm_dir:
        dpath = os.path.join(dist_hm_dir, str(rx), f"{rz}.bin")
        os.makedirs(os.path.dirname(dpath), exist_ok=True)
        with open(dpath + ".tmp", "wb") as f:
            f.write(hm_bytes)
        os.replace(dpath + ".tmp", dpath)

    return (rx, rz, chunk_cnt)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--world", required=True)
    ap.add_argument("--cache", required=True)
    ap.add_argument("--box", default="", help="Optional rx0,rx1,rz0,rz1 region filter")
    ap.add_argument("--workers", type=int, default=0)
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--hm-only", action="store_true", help="Fast refresh of 64x64 natural-ground heightmaps only (no PNG re-render)")
    ap.add_argument("--output", default="", help="Optional dist dir to also update dist/hm/{rx}/{rz}.bin directly (for --hm-only)")
    args = ap.parse_args()

    region_dir = os.path.join(args.world, "region")
    png_dir = os.path.join(args.cache, "raw_png")
    hm_dir = os.path.join(args.cache, "hm")
    os.makedirs(png_dir, exist_ok=True)
    os.makedirs(hm_dir, exist_ok=True)

    box = None
    if args.box:
        parts = [int(x) for x in args.box.split(",")]
        if len(parts) == 4:
            box = tuple(parts)  # rx0, rx1, rz0, rz1

    state_path = os.path.join(args.cache, "region_state.json")
    prev_state = {}
    if not args.force and os.path.exists(state_path):
        try:
            prev_state = json.load(open(state_path, encoding="utf-8"))
        except Exception:
            prev_state = {}

    all_regions = []
    todo = []
    new_state = dict(prev_state)
    dist_hm_dir = os.path.join(args.output, "hm") if (args.hm_only and args.output) else ""
    existing_dist_hm = set()
    if dist_hm_dir and os.path.isdir(dist_hm_dir):
        for rx_d in os.listdir(dist_hm_dir):
            rx_p = os.path.join(dist_hm_dir, rx_d)
            if not os.path.isdir(rx_p):
                continue
            for fn in os.listdir(rx_p):
                if fn.endswith(".bin"):
                    existing_dist_hm.add(f"{rx_d},{fn[:-4]}")

    for p in sorted(glob.glob(os.path.join(region_dir, "r.*.*.mca"))):
        m = re.match(r"r\.(-?\d+)\.(-?\d+)\.mca$", os.path.basename(p))
        if not m:
            continue
        rx, rz = int(m.group(1)), int(m.group(2))
        if box and not (box[0] <= rx <= box[1] and box[2] <= rz <= box[3]):
            continue
        st = os.stat(p)
        if st.st_size < 8192:
            continue
        key = f"{rx},{rz}"
        sig = [st.st_mtime_ns, st.st_size]
        png_exists = os.path.exists(os.path.join(png_dir, f"r.{rx}.{rz}.png"))
        hm_exists = os.path.exists(os.path.join(hm_dir, f"r.{rx}.{rz}.bin"))
        all_regions.append([rx, rz])
        if args.hm_only:
            if not existing_dist_hm or key in existing_dist_hm:
                todo.append((p, rx, rz, png_dir, hm_dir, True, dist_hm_dir))
        elif args.force or not png_exists or not hm_exists or prev_state.get(key) != sig:
            todo.append((p, rx, rz, png_dir, hm_dir, False, ""))
            new_state[key] = sig

    t0 = time.monotonic()
    n_workers = args.workers if args.workers > 0 else mp.cpu_count()
    changed = []
    rendered_chunks = 0
    if todo:
        print(f"[render_regions] Rendering {len(todo)}/{len(all_regions)} changed regions on {n_workers} cores...", flush=True)
        done_cnt = 0
        with mp.Pool(processes=n_workers) as pool:
            for res in pool.imap_unordered(render_one, todo, chunksize=2):
                done_cnt += 1
                if res:
                    rx, rz, cc = res
                    changed.append([rx, rz])
                    rendered_chunks += cc
                if len(todo) >= 200 and (done_cnt % 200 == 0 or done_cnt == len(todo)):
                    print(f"[render_regions]   progress: {done_cnt}/{len(todo)} ({time.monotonic() - t0:.1f}s)", flush=True)
    else:
        print(f"[render_regions] All {len(all_regions)} regions up to date (0 changed).", flush=True)

    if args.hm_only:
        print(f"[render_regions] --hm-only done in {time.monotonic() - t0:.2f}s ({len(changed)} heightmaps updated, {rendered_chunks:,} chunks).", flush=True)
        return

    valid_regions = [
        [rx, rz] for rx, rz in all_regions
        if os.path.exists(os.path.join(png_dir, f"r.{rx}.{rz}.png"))
    ]
    valid_keys = {f"{rx},{rz}" for rx, rz in valid_regions}

    # Clean up stale cached PNGs/heightmaps when regions are deleted (full-world runs only)
    removed = []
    if not box:
        stale_keys = set(new_state.keys()) - valid_keys
        for fname in os.listdir(png_dir):
            m = re.match(r"r\.(-?\d+)\.(-?\d+)\.png$", fname)
            if m:
                k = f"{int(m.group(1))},{int(m.group(2))}"
                if k not in valid_keys:
                    stale_keys.add(k)
        for k in sorted(stale_keys):
            rx_s, rz_s = k.split(",")
            rx_i, rz_i = int(rx_s), int(rz_s)
            for stale_p in (
                os.path.join(png_dir, f"r.{rx_i}.{rz_i}.png"),
                os.path.join(hm_dir, f"r.{rx_i}.{rz_i}.bin"),
            ):
                if os.path.exists(stale_p):
                    try:
                        os.remove(stale_p)
                    except OSError:
                        pass
            new_state.pop(k, None)
            removed.append([rx_i, rz_i])

    state_tmp = state_path + ".tmp"
    with open(state_tmp, "w", encoding="utf-8") as f:
        json.dump(new_state, f)
    os.replace(state_tmp, state_path)

    summary = {
        "allRegions": valid_regions,
        "changedRegions": changed,
        "removedRegions": removed,
        "partial": bool(box),
        "renderedChunks": rendered_chunks,
        "elapsedSec": round(time.monotonic() - t0, 2),
    }
    summary_path = os.path.join(args.cache, "render_summary.json")
    summary_tmp = summary_path + ".tmp"
    with open(summary_tmp, "w", encoding="utf-8") as f:
        json.dump(summary, f)
    os.replace(summary_tmp, summary_path)
    print(f"[render_regions] Done in {summary['elapsedSec']}s ({len(changed)} updated, {len(removed)} removed, {rendered_chunks:,} chunks).", flush=True)


if __name__ == "__main__":
    main()
