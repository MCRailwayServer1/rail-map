#!/usr/bin/env python3
"""
Natural-Ground-Only 256x256 Texture Renderer for 3D terrain under buildings & viaducts.

For every region listed in dist/bldg/index.json, renders a 256x256 top-down RGBA PNG
into .cache/ground_png/r.{rx}.{rz}.png skipping ALL artificial building/viaduct/rail blocks
so elevated bridges & stations do NOT cast a "ghost painted reflection" onto water/ground below!
"""
import argparse
import json
import multiprocessing as mp
import os
import struct
import sys
import time
import zlib

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import render_regions as rr
import build_buildings as bb

_GROUND_TEX_CACHE = {}


def classify_for_ground_tex(name: str):
    """
    Returns (cls, (r, g, b)):
      0 = skip (air, plants, AND all artificial buildings/viaducts/rails/bridges!)
      1 = natural water
      2 = natural ground or natural trees/foliage
    """
    hit = _GROUND_TEX_CACHE.get(name)
    if hit is not None:
        return hit

    if name in rr.SKIP_BLOCKS or ":" not in name:
        res = (0, (0, 0, 0))
    elif name in rr.WATER_BLOCKS:
        res = (1, (45, 95, 175))
    elif rr.is_natural_ground(name):
        res = (2, rr.block_color(name))
    else:
        path = name.split(":", 1)[1]
        # Keep natural trees & foliage so forests blend seamlessly with adjacent regions
        if path.endswith(("_leaves", "_log", "_wood", "_bark", "_foliage")) or "leaves" in path:
            res = (2, rr.block_color(name))
        else:
            # Anything artificial (buildings, viaducts, bridges, rails, platforms, wires) is skipped!
            res = (0, (0, 0, 0))
    _GROUND_TEX_CACHE[name] = res
    return res


def render_ground_one(job):
    mca_path, rx, rz, out_png_dir = job
    if not os.path.exists(mca_path) or os.path.getsize(mca_path) < 8192:
        return None
    data = open(mca_path, "rb").read()

    W = 256
    base_r = bytearray(W * W)
    base_g = bytearray(W * W)
    base_b = bytearray(W * W)
    present = bytearray(W * W)
    heights = [-999] * (W * W)
    water_depth = bytearray(W * W)

    chunk_cnt = 0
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
            cx, cz, sections, hm_ws = rr.parse_chunk_surface(raw)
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
            names = [p.get("Name", "") for p in pal]
            cls = []
            cols = []
            any_keep = False
            for nm in names:
                ct, col = classify_for_ground_tex(nm)
                cls.append(ct)
                cols.append(col)
                if ct != 0:
                    any_keep = True
            if not any_keep:
                continue
            longs = bs.get("data")
            bits = max(4, (len(names) - 1).bit_length()) if len(names) > 1 else 0
            per_long = (64 // bits) if bits else 0
            mask = ((1 << bits) - 1) if bits else 0
            sec_info.append((s.get("Y", 0), names, longs, bits, per_long, mask, cls, cols))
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

        px0 = lcx * 8
        pz0 = lcz * 8
        for lz_i in range(8):
            lz = lz_i * 2
            row_off = (pz0 + lz_i) * W + px0
            lz4 = lz << 4
            for lx_i in range(8):
                lx = lx_i * 2
                col_i = lz4 | lx
                pidx = row_off + lx_i
                present[pidx] = 1
                max_y = ws_vals[col_i] + 1 if ws_vals else 319

                w_top = -999
                found = False
                for sy, names, longs, bits, per_long, mask, cls, cols in sec_info:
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
                            water_depth[pidx] = d
                            t = min(0.88, 0.35 + d * 0.032)
                            wr = int(28 + (1.0 - t) * 40)
                            wg = int(74 + (1.0 - t) * 75)
                            wb = int(148 + (1.0 - t) * 65)
                            base_r[pidx] = int(r * (1 - t) + wr * t)
                            base_g[pidx] = int(g * (1 - t) + wg * t)
                            base_b[pidx] = int(b * (1 - t) + wb * t)
                            heights[pidx] = w_top
                        else:
                            base_r[pidx] = r; base_g[pidx] = g; base_b[pidx] = b
                            heights[pidx] = y
                        found = True
                        break

                    for ly in range(top_ly, -1, -1):
                        bidx = (ly << 8) | col_i
                        pi = ((longs[bidx // per_long] & 0xFFFFFFFFFFFFFFFF) >> ((bidx % per_long) * bits)) & mask
                        ct = cls[pi]
                        if ct == 0:
                            continue
                        if ct == 1:
                            if w_top == -999:
                                w_top = sec_bot + ly
                            continue
                        y = sec_bot + ly
                        r, g, b = cols[pi]
                        if w_top != -999:
                            d = min(32, max(1, w_top - y))
                            water_depth[pidx] = d
                            t = min(0.88, 0.35 + d * 0.032)
                            wr = int(28 + (1.0 - t) * 40)
                            wg = int(74 + (1.0 - t) * 75)
                            wb = int(148 + (1.0 - t) * 65)
                            base_r[pidx] = int(r * (1 - t) + wr * t)
                            base_g[pidx] = int(g * (1 - t) + wg * t)
                            base_b[pidx] = int(b * (1 - t) + wb * t)
                            heights[pidx] = w_top
                        else:
                            base_r[pidx] = r; base_g[pidx] = g; base_b[pidx] = b
                            heights[pidx] = y
                        found = True
                        break
                    if found:
                        break
                if not found and w_top != -999:
                    base_r[pidx] = 28; base_g[pidx] = 74; base_b[pidx] = 148
                    heights[pidx] = w_top

    if chunk_cnt == 0:
        return None

    rgba = bytearray(W * W * 4)
    for z in range(W):
        zW = z * W
        zn = (z - 1 if z > 0 else 0) * W
        for x in range(W):
            i = zW + x
            if not present[i]:
                continue
            h = heights[i]
            if h == -999:
                continue
            if water_depth[i] > 0:
                shade = 1.0
            else:
                hn = heights[zn + x]
                hw = heights[zW + (x - 1 if x > 0 else 0)]
                dn = (h - hn) if hn != -999 else 0
                dw = (h - hw) if hw != -999 else 0
                slope = dn * 0.7 + dw * 0.3
                shade = 1.0 + max(-0.24, min(0.20, slope * 0.055))
            o = i * 4
            rgba[o] = min(255, max(0, int(base_r[i] * shade)))
            rgba[o + 1] = min(255, max(0, int(base_g[i] * shade)))
            rgba[o + 2] = min(255, max(0, int(base_b[i] * shade)))
            rgba[o + 3] = 255

    rr.write_png_rgba(os.path.join(out_png_dir, f"r.{rx}.{rz}.png"), W, W, rgba)
    return (rx, rz)


def main():
    ap = argparse.ArgumentParser(description="Render 256x256 natural-ground-only PNGs for regions with 3D buildings")
    ap.add_argument("--world", required=True)
    ap.add_argument("--cache", required=True)
    ap.add_argument("--output", required=True)
    ap.add_argument("--workers", type=int, default=4)
    args = ap.parse_args()

    idx_path = os.path.join(args.output, "bldg", "index.json")
    if not os.path.isfile(idx_path):
        print("[build_ground_tex] No bldg/index.json found; skipping.")
        return
    idx = json.load(open(idx_path, encoding="utf-8"))
    regs = idx.get("regions", [])
    pairs = [(regs[i], regs[i + 1]) for i in range(0, len(regs), 2)]

    out_png_dir = os.path.join(args.cache, "ground_png")
    os.makedirs(out_png_dir, exist_ok=True)
    region_dir = os.path.join(args.world, "region")

    jobs = []
    for rx, rz in pairs:
        mca = os.path.join(region_dir, f"r.{rx}.{rz}.mca")
        if os.path.isfile(mca):
            jobs.append((mca, rx, rz, out_png_dir))

    t0 = time.monotonic()
    print(f"[build_ground_tex] Rendering {len(jobs)} 256x256 natural-ground textures on {args.workers} workers...", flush=True)
    done = 0
    with mp.Pool(processes=args.workers) as pool:
        for res in pool.imap_unordered(render_ground_one, jobs, chunksize=2):
            if res:
                done += 1
            if len(jobs) >= 100 and (done % 150 == 0 or done == len(jobs)):
                print(f"[build_ground_tex]   progress: {done}/{len(jobs)} ({time.monotonic() - t0:.1f}s)", flush=True)

    print(f"[build_ground_tex] Done in {time.monotonic() - t0:.2f}s ({done} PNGs ready).", flush=True)


if __name__ == "__main__":
    main()
