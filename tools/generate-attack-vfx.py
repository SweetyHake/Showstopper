#!/usr/bin/env python3
"""
Procedural 60fps VP9-alpha (.webm) combat VFX generator for Showstopper.
Generates self-contained Sequencer-compatible effects in assets/attacks/
with zero external JB2A dependency.

All directional assets point toward +X (right, 0 rad) to match Sequencer's
rotateTowards() / moveTowards() convention.
"""

from __future__ import annotations

import math
import os
import subprocess
import sys
from pathlib import Path

import cv2
import imageio_ffmpeg
import numpy as np


ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "assets" / "attacks"
FPS = 60


def encode_webm_alpha(frames_rgba: list[np.ndarray], out_path: Path, fps: int = FPS) -> None:
    """Encode list of uint8 RGBA (straight-alpha) frames into VP9 .webm with yuva420p alpha."""
    out_path.parent.mkdir(parents=True, exist_ok=True)
    h, w, c = frames_rgba[0].shape
    assert c == 4
    ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
    cmd = [
        ffmpeg,
        "-y",
        "-f", "rawvideo",
        "-vcodec", "rawvideo",
        "-pix_fmt", "rgba",
        "-s", f"{w}x{h}",
        "-r", str(fps),
        "-i", "-",
        "-an",
        "-c:v", "libvpx-vp9",
        "-pix_fmt", "yuva420p",
        "-auto-alt-ref", "0",
        "-b:v", "0",
        "-crf", "24",
        "-deadline", "good",
        "-cpu-used", "2",
        str(out_path),
    ]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    assert proc.stdin is not None
    raw = b"".join(frame.tobytes() for frame in frames_rgba)
    _, err = proc.communicate(input=raw)
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg failed for {out_path.name}:\n{err.decode('utf-8', errors='replace')}")


def hdr_to_straight_rgba(rgb_hdr: np.ndarray, alpha_extra: np.ndarray | None = None) -> np.ndarray:
    """
    Convert additive HDR linear-ish light buffer (H, W, 3) into crisp straight-alpha RGBA8.
    Preserves bright white-hot cores and vivid colored halos without dark premultiplied fringes.
    """
    # Soft tonemap for intense cores (>1.0 blooms toward white naturally across channels)
    lum = np.max(rgb_hdr, axis=-1)
    if alpha_extra is not None:
        lum_a = np.maximum(lum, alpha_extra)
    else:
        lum_a = lum

    # Smooth alpha curve with clean zero floor near edges
    alpha = np.clip((lum_a - 0.012) / 0.988, 0.0, 1.0)
    alpha = np.power(alpha, 0.82)

    # Unpremultiply HDR color by alpha, allowing >1 energy to spill across channels (white core)
    spill = np.maximum(0.0, lum - 1.0)
    rgb = rgb_hdr + spill[..., None] * 0.42
    safe_a = np.maximum(alpha[..., None], 1e-4)
    straight = np.clip(rgb / np.minimum(safe_a, 1.0), 0.0, 1.0)
    straight = np.where(alpha[..., None] > 0.002, straight, 0.0)

    out = np.zeros((*rgb_hdr.shape[:2], 4), dtype=np.uint8)
    out[..., :3] = np.round(straight * 255.0).astype(np.uint8)
    out[..., 3] = np.round(alpha * 255.0).astype(np.uint8)
    return out


def add_bloom(hdr: np.ndarray, sigma1: float = 5.0, sigma2: float = 16.0, w1: float = 0.45, w2: float = 0.28) -> np.ndarray:
    h, w = hdr.shape[:2]
    yy = np.abs(np.linspace(-1.0, 1.0, h, dtype=np.float32))[:, None]
    xx = np.abs(np.linspace(-1.0, 1.0, w, dtype=np.float32))[None, :]
    edge_d = np.maximum(xx, yy)
    pre_guard = np.clip((0.94 - edge_d) / 0.14, 0.0, 1.0) ** 1.4
    hdr = hdr * pre_guard[..., None]
    b1 = cv2.GaussianBlur(hdr, (0, 0), sigmaX=sigma1, sigmaY=sigma1)
    b2 = cv2.GaussianBlur(hdr, (0, 0), sigmaX=sigma2, sigmaY=sigma2)
    out = hdr + b1 * w1 + b2 * w2
    post_guard = np.clip((0.995 - edge_d) / 0.09, 0.0, 1.0) ** 1.5
    return out * post_guard[..., None]


def make_grid(w: int, h: int) -> tuple[np.ndarray, np.ndarray]:
    ys = np.linspace(-1.0, 1.0, h, dtype=np.float32)
    xs = np.linspace(-1.0, 1.0, w, dtype=np.float32)
    x, y = np.meshgrid(xs, ys)
    # Keep aspect ratio square in y if w != h
    if w > h:
        x = x * (w / h)
    elif h > w:
        y = y * (h / w)
    return x, y


def angular_noise(theta: np.ndarray, seed: int, freqs: tuple[int, ...] = (5, 9, 17, 29)) -> np.ndarray:
    rng = np.random.default_rng(seed)
    acc = np.zeros_like(theta, dtype=np.float32)
    amp = 0.55
    for f in freqs:
        phase = float(rng.uniform(0, math.tau))
        acc += amp * np.sin(theta * f + phase)
        amp *= 0.58
    return acc


def draw_sparks(
    hdr: np.ndarray,
    sparks: list[dict],
    t: float,
    w: int,
    h: int,
    aspect_x: float = 1.0,
) -> None:
    """Draw anti-aliased motion-stretched spark streaks onto HDR float32 canvas."""
    scale = np.zeros((h, w, 3), dtype=np.float32)
    for sp in sparks:
        t0 = sp["t0"]
        life = sp["life"]
        u = (t - t0) / life
        if u <= 0.0 or u >= 1.0:
            continue
        # Fast deceleration drag
        ease = 1.0 - pow(1.0 - u, 2.6)
        ease_prev = 1.0 - pow(1.0 - max(0.0, u - 0.14), 2.6)
        ang = sp["ang"] + sp.get("curve", 0.0) * u
        ca, sa = math.cos(ang), math.sin(ang)
        r0 = sp["r0"] + sp["dist"] * ease_prev
        r1 = sp["r0"] + sp["dist"] * ease
        x0, y0 = sp["ox"] + ca * r0, sp["oy"] + sa * r0
        x1, y1 = sp["ox"] + ca * r1, sp["oy"] + sa * r1

        px0 = int(round((x0 / aspect_x * 0.5 + 0.5) * (w - 1)))
        py0 = int(round((y0 * 0.5 + 0.5) * (h - 1)))
        px1 = int(round((x1 / aspect_x * 0.5 + 0.5) * (w - 1)))
        py1 = int(round((y1 * 0.5 + 0.5) * (h - 1)))

        fade = (1.0 - u) ** 1.35 * min(1.0, u * 9.0)
        col = tuple(float(c * fade * sp.get("intensity", 1.4)) for c in sp["color"])
        thick = max(1, int(round(sp.get("thick", 2.0) * (1.0 - 0.5 * u))))
        cv2.line(scale, (px0, py0), (px1, py1), col, thickness=thick, lineType=cv2.LINE_AA)

    hdr += scale


# ---------------------------------------------------------------------------
# 1. SLASH ARC (512x512, 24 frames) — points +X, supports mirrorY & tint
# ---------------------------------------------------------------------------
def gen_slash_arc() -> list[np.ndarray]:
    w = h = 512
    n_frames = 24
    x, y = make_grid(w, h)
    # Shift arc center slightly left so crescent sweeps right (+X) across contact
    cx, cy = -0.18, 0.0
    dx, dy = x - cx, y - cy
    r = np.hypot(dx, dy)
    theta = np.arctan2(dy, dx)  # 0 at +X
    wisp = angular_noise(theta, seed=101, freqs=(6, 13, 23, 37))

    rng = np.random.default_rng(101)
    sparks = []
    for _ in range(24):
        ang = float(rng.uniform(-1.15, 1.15))
        sparks.append({
            "ox": cx + math.cos(ang) * 0.56,
            "oy": cy + math.sin(ang) * 0.56,
            "r0": 0.0,
            "dist": float(rng.uniform(0.18, 0.46)),
            "ang": ang + float(rng.uniform(-0.35, 0.35)),
            "curve": float(rng.uniform(-0.3, 0.3)),
            "t0": float(rng.uniform(0.04, 0.22)),
            "life": float(rng.uniform(0.45, 0.78)),
            "color": (1.5, 1.28, 0.95),
            "thick": float(rng.uniform(1.6, 3.0)),
            "intensity": float(rng.uniform(1.1, 1.8)),
        })

    frames: list[np.ndarray] = []
    for i in range(n_frames):
        t = i / (n_frames - 1)
        hdr = np.zeros((h, w, 3), dtype=np.float32)

        if t < 0.94:
            # Sweep head goes from -1.35 rad (top-left-ish) to +1.25 rad (bottom-right) very fast
            sweep_u = min(1.0, t / 0.34)
            head_ease = 1.0 - pow(1.0 - sweep_u, 3.2)
            tail_u = max(0.0, (t - 0.07) / 0.72)
            tail_ease = tail_u ** 1.45

            a_start = -1.32 + 2.35 * tail_ease
            a_end = -1.32 + 2.62 * head_ease

            if a_end > a_start + 0.02:
                span = a_end - a_start
                u_arc = (theta - a_start) / max(span, 1e-4)
                in_arc = (u_arc >= 0.0) & (u_arc <= 1.0)

                # Tapered crescent profile: sharpest & brightest near leading edge (u_arc ~ 0.82)
                u_clamped = np.clip(u_arc, 0.0, 1.0)
                profile = np.where(in_arc, np.maximum(0.0, np.sin(u_clamped * math.pi)) ** 0.65, 0.0)
                lead_boost = np.where(in_arc, u_clamped ** 1.6, 0.0)

                base_r = 0.64 + 0.11 * t + 0.018 * wisp * t
                half_thick = (0.105 * (1.0 - 0.62 * t)) * (0.35 + 0.85 * profile)
                radial_dist = np.abs(r - base_r) / np.maximum(half_thick, 1e-4)

                blade_core = np.exp(-(radial_dist ** 2) * 2.8) * profile
                blade_aura = np.exp(-(radial_dist ** 2) * 0.75) * profile

                # Secondary inner wind-scar echo
                echo_r = base_r - 0.11 - 0.04 * t
                echo_dist = np.abs(r - echo_r) / np.maximum(half_thick * 0.55, 1e-4)
                echo = np.exp(-(echo_dist ** 2) * 3.2) * profile * max(0.0, 1.0 - t * 1.45)

                # Clean erosion near tail end
                dissolve = max(0.0, 1.0 - max(0.0, (t - 0.45) / 0.49) ** 1.5)
                erode_mask = np.clip(1.0 + 0.35 * wisp - max(0.0, t - 0.52) * 1.9, 0.0, 1.0)
                energy = dissolve * erode_mask

                # Color: cool silver-cyan steel aura + blazing white core (also tints cleanly!)
                col_aura = np.array([0.62, 0.84, 1.15], dtype=np.float32)
                col_core = np.array([1.55, 1.58, 1.65], dtype=np.float32)
                hdr += (blade_aura[..., None] * col_aura * 0.85 + blade_core[..., None] * col_core * (1.15 + 0.55 * lead_boost[..., None])) * energy[..., None]
                hdr += echo[..., None] * np.array([0.85, 0.95, 1.2], dtype=np.float32) * 0.65 * dissolve

        # Contact flash at (+0.45, 0) on frames 2..8
        if 0.05 <= t <= 0.38:
            ft = (t - 0.05) / 0.33
            f_amp = math.sin(ft * math.pi) * (1.0 - ft * 0.5)
            fx, fy = x - 0.44, y
            fr = np.hypot(fx, fy)
            fa = np.arctan2(fy, fx)
            star = np.exp(-fr * 9.5) + np.exp(-fr * 4.2) * (np.abs(np.cos(fa * 2.0 + 0.4)) ** 14)
            hdr += (star * f_amp * 1.45)[..., None] * np.array([1.3, 1.25, 1.15], dtype=np.float32)

        draw_sparks(hdr, sparks, t, w, h)
        hdr = add_bloom(hdr, sigma1=4.5, sigma2=15.0, w1=0.48, w2=0.26)
        frames.append(hdr_to_straight_rgba(hdr))

    # Guarantee final frame clean zero
    frames[-1][:] = 0
    return frames


# ---------------------------------------------------------------------------
# 2. PIERCE THRUST (640x320, 22 frames) — supersonic lance along +X
# ---------------------------------------------------------------------------
def gen_pierce_thrust() -> list[np.ndarray]:
    w, h = 640, 320
    n_frames = 22
    aspect_x = w / h  # 2.0 -> x in [-2, 2], y in [-1, 1]
    x, y = make_grid(w, h)

    rng = np.random.default_rng(202)
    sparks = []
    for _ in range(26):
        ang = float(rng.normal(0.0, 0.26))
        sparks.append({
            "ox": -0.15,
            "oy": 0.0,
            "r0": 0.05,
            "dist": float(rng.uniform(0.55, 1.65)),
            "ang": ang,
            "curve": float(rng.uniform(-0.12, 0.12)),
            "t0": float(rng.uniform(0.02, 0.18)),
            "life": float(rng.uniform(0.42, 0.76)),
            "color": (1.55, 1.38, 1.05),
            "thick": float(rng.uniform(1.5, 2.8)),
            "intensity": float(rng.uniform(1.2, 1.9)),
        })

    frames: list[np.ndarray] = []
    for i in range(n_frames):
        t = i / (n_frames - 1)
        hdr = np.zeros((h, w, 3), dtype=np.float32)

        if t < 0.92:
            shoot_u = min(1.0, t / 0.24)
            tip_x = -1.35 + 3.05 * (1.0 - pow(1.0 - shoot_u, 3.5))
            tail_x = -1.45 + 2.85 * (max(0.0, (t - 0.06) / 0.78) ** 1.35)

            if tip_x > tail_x + 0.05:
                u_len = (x - tail_x) / (tip_x - tail_x)
                in_len = (u_len >= 0.0) & (u_len <= 1.0)
                u_c = np.clip(u_len, 0.0, 1.0)
                taper = np.where(in_len, (u_c ** 0.75) * (np.maximum(0.0, np.sin(u_c * math.pi)) ** 0.45), 0.0)
                half_w = (0.075 * (1.0 - 0.58 * t)) * (0.25 + 0.95 * taper)
                yd = np.abs(y) / np.maximum(half_w, 1e-4)

                lance_core = np.exp(-(yd ** 2) * 3.2) * taper
                lance_aura = np.exp(-(yd ** 2) * 0.75) * taper
                fade = (1.0 - max(0.0, (t - 0.32) / 0.60)) ** 1.4

                hdr += (
                    lance_aura[..., None] * np.array([0.65, 0.88, 1.25], dtype=np.float32) * 0.9
                    + lance_core[..., None] * np.array([1.65, 1.62, 1.55], dtype=np.float32) * 1.45
                ) * fade

            # Supersonic Mach shock-rings around entry (-0.05, 0) and mid (+0.35, 0)
            for idx_ring, rx0 in enumerate((-0.12, 0.32)):
                rt = (t - 0.05 * idx_ring) / 0.68
                if 0.0 < rt < 1.0:
                    re = 1.0 - (1.0 - rt) ** 2.4
                    ex = (x - (rx0 + 0.18 * re)) / 0.32
                    ey = y / (0.18 + 0.58 * re)
                    er = np.hypot(ex, ey)
                    ring = np.exp(-((er - 1.0) / 0.16) ** 2 * 2.5) * ((1.0 - rt) ** 1.6) * (x > rx0 - 0.25)
                    hdr += ring[..., None] * np.array([0.95, 1.12, 1.35], dtype=np.float32) * 0.95

            # Entry starflash at (0, 0)
            if t < 0.36:
                st = t / 0.36
                sr = np.hypot(x * 0.65, y * 1.25)
                sa = np.arctan2(y, x)
                rays = np.abs(np.cos(sa * 2.0)) ** 18
                burst = (np.exp(-sr * 8.0) + np.exp(-sr * 2.8) * rays) * ((1.0 - st) ** 1.5)
                hdr += burst[..., None] * np.array([1.5, 1.45, 1.3], dtype=np.float32) * 1.3

        draw_sparks(hdr, sparks, t, w, h, aspect_x=aspect_x)
        hdr = add_bloom(hdr, sigma1=4.0, sigma2=13.0, w1=0.45, w2=0.25)
        frames.append(hdr_to_straight_rgba(hdr))

    frames[-1][:] = 0
    return frames


# ---------------------------------------------------------------------------
# 3. BLUDGEON IMPACT (512x512, 26 frames) — heavy radial shockwave + crown
# ---------------------------------------------------------------------------
def gen_bludgeon_impact() -> list[np.ndarray]:
    w = h = 512
    n_frames = 26
    x, y = make_grid(w, h)
    r = np.hypot(x, y)
    theta = np.arctan2(y, x)
    spike_noise = angular_noise(theta, seed=303, freqs=(7, 13, 21, 33))
    dust_noise = angular_noise(theta, seed=309, freqs=(4, 9, 16))

    rng = np.random.default_rng(303)
    sparks = []
    for _ in range(32):
        ang = float(rng.uniform(-math.pi, math.pi))
        sparks.append({
            "ox": 0.0,
            "oy": 0.0,
            "r0": float(rng.uniform(0.04, 0.14)),
            "dist": float(rng.uniform(0.35, 0.82)),
            "ang": ang,
            "curve": float(rng.uniform(-0.2, 0.2)),
            "t0": float(rng.uniform(0.0, 0.12)),
            "life": float(rng.uniform(0.45, 0.85)),
            "color": (1.45, 1.12, 0.72),
            "thick": float(rng.uniform(1.8, 3.4)),
            "intensity": float(rng.uniform(1.0, 1.6)),
        })

    frames: list[np.ndarray] = []
    for i in range(n_frames):
        t = i / (n_frames - 1)
        hdr = np.zeros((h, w, 3), dtype=np.float32)

        if t < 0.94:
            # 1) Core impact flash + jagged spike crown
            if t < 0.48:
                ct = t / 0.48
                ce = 1.0 - (1.0 - ct) ** 2.8
                crown_r = (0.18 + 0.56 * ce) * (0.72 + 0.38 * np.abs(spike_noise))
                crown = np.clip(1.0 - r / np.maximum(crown_r, 1e-4), 0.0, 1.0) ** 1.7
                rim = np.exp(-((r - crown_r * 0.88) / 0.055) ** 2 * 2.2) * (r <= crown_r * 1.08)
                cfade = (1.0 - ct) ** 1.45
                hdr += (
                    crown[..., None] * np.array([1.25, 0.95, 0.62], dtype=np.float32) * 0.9
                    + rim[..., None] * np.array([1.55, 1.38, 1.05], dtype=np.float32) * 1.35
                ) * cfade

            # 2) Primary & secondary shockwave rings
            for delay, max_r, width, strength in ((0.0, 0.72, 0.070, 1.35), (0.09, 0.54, 0.052, 0.9)):
                rt = (t - delay) / (0.86 - delay)
                if 0.0 < rt < 1.0:
                    re = 1.0 - (1.0 - rt) ** 2.6
                    ring_r = (0.10 + max_r * re) + 0.028 * dust_noise * re
                    rw = width * (1.0 - 0.45 * rt)
                    ring = np.exp(-((r - ring_r) / np.maximum(rw, 1e-4)) ** 2 * 2.4)
                    erode = np.clip(1.1 + 0.45 * dust_noise - rt * 1.25, 0.0, 1.0)
                    rfade = ((1.0 - rt) ** 1.3) * erode
                    hdr += ring[..., None] * np.array([1.35, 1.12, 0.82], dtype=np.float32) * (strength * rfade)[..., None]

        draw_sparks(hdr, sparks, t, w, h)
        hdr = add_bloom(hdr, sigma1=4.5, sigma2=14.0, w1=0.44, w2=0.26)
        frames.append(hdr_to_straight_rgba(hdr))

    frames[-1][:] = 0
    return frames


# ---------------------------------------------------------------------------
# 4. SHIELD BLOCK (512x512, 24 frames) — golden-steel barrier facing +X
# ---------------------------------------------------------------------------
def gen_shield_block() -> list[np.ndarray]:
    w = h = 512
    n_frames = 24
    x, y = make_grid(w, h)
    # Barrier centered around defender origin (-0.15, 0), curved shell at radius ~0.52 facing +X
    cx, cy = -0.22, 0.0
    dx, dy = x - cx, y - cy
    r = np.hypot(dx, dy)
    theta = np.arctan2(dy, dx)
    hex_ripple = np.abs(np.sin(theta * 14.0) * np.sin(r * 28.0))
    n_wisp = angular_noise(theta, seed=404, freqs=(8, 15, 27))

    rng = np.random.default_rng(404)
    sparks = []
    for _ in range(34):
        # Sparks ricochet outward/sideways into +X fan
        ang = float(rng.uniform(-1.38, 1.38))
        sparks.append({
            "ox": 0.28,
            "oy": float(rng.uniform(-0.08, 0.08)),
            "r0": 0.02,
            "dist": float(rng.uniform(0.28, 0.72)),
            "ang": ang,
            "curve": float(rng.uniform(-0.35, 0.35)),
            "t0": float(rng.uniform(0.0, 0.10)),
            "life": float(rng.uniform(0.45, 0.88)),
            "color": (1.65, 1.22, 0.55),
            "thick": float(rng.uniform(1.6, 3.2)),
            "intensity": float(rng.uniform(1.2, 2.0)),
        })

    frames: list[np.ndarray] = []
    for i in range(n_frames):
        t = i / (n_frames - 1)
        hdr = np.zeros((h, w, 3), dtype=np.float32)

        if t < 0.94:
            # Curved aegis barrier arc across [-1.05, +1.05] rad
            arc_span = 1.02 * (0.75 + 0.25 * min(1.0, t / 0.18))
            ang_mask = np.clip(1.0 - (np.abs(theta) / arc_span) ** 2.4, 0.0, 1.0)
            shell_r = 0.50 + 0.06 * (1.0 - (1.0 - t) ** 2.5)
            shell_w = 0.052 * (1.0 - 0.35 * t)
            shell = np.exp(-((r - shell_r) / shell_w) ** 2 * 2.5) * ang_mask

            # Shock ripple spreading along the shield arc from theta=0 outward
            wave_pos = min(1.2, t * 2.8)
            wave = np.exp(-((np.abs(theta) - wave_pos) / 0.24) ** 2 * 2.0) * shell
            fade = (1.0 - max(0.0, (t - 0.16) / 0.78)) ** 1.45
            erode = np.clip(1.15 + 0.3 * n_wisp - t * 1.15, 0.0, 1.0)

            col_gold = np.array([1.45, 1.15, 0.58], dtype=np.float32)
            col_steel = np.array([0.85, 1.12, 1.45], dtype=np.float32)
            hdr += (
                shell[..., None] * (col_gold * 0.85 + col_steel * 0.45 * hex_ripple[..., None])
                + wave[..., None] * np.array([1.65, 1.55, 1.25], dtype=np.float32) * 1.15
            ) * (fade * erode)[..., None]

            # Bright metallic clash star at impact point (+0.28, 0)
            if t < 0.42:
                ct = t / 0.42
                sx, sy = x - 0.28, y
                sr = np.hypot(sx, sy)
                sa = np.arctan2(sy, sx)
                cross = (np.abs(np.cos(sa * 2.0 + 0.35)) ** 20 + np.abs(np.cos(sa * 4.0)) ** 28 * 0.5)
                clash = (np.exp(-sr * 9.0) * 1.4 + np.exp(-sr * 3.0) * cross * 1.2) * ((1.0 - ct) ** 1.6)
                hdr += clash[..., None] * np.array([1.65, 1.48, 1.1], dtype=np.float32)

        draw_sparks(hdr, sparks, t, w, h)
        hdr = add_bloom(hdr, sigma1=4.2, sigma2=14.0, w1=0.46, w2=0.26)
        frames.append(hdr_to_straight_rgba(hdr))

    frames[-1][:] = 0
    return frames


# ---------------------------------------------------------------------------
# 5. CRIT BURST (640x640, 36 frames) — replaces jb2a.impact.004.orange!
# ---------------------------------------------------------------------------
def gen_crit_burst() -> list[np.ndarray]:
    w = h = 640
    n_frames = 36
    x, y = make_grid(w, h)
    r = np.hypot(x, y)
    theta = np.arctan2(y, x)
    flare_noise = angular_noise(theta, seed=505, freqs=(6, 11, 19, 31))
    speed_rays = np.abs(np.cos(theta * 12.0 + flare_noise * 0.5)) ** 22 + np.abs(np.cos(theta * 5.0 - 0.4)) ** 16 * 0.7

    rng = np.random.default_rng(505)
    sparks = []
    for _ in range(48):
        ang = float(rng.uniform(-math.pi, math.pi))
        hot = rng.random() < 0.55
        sparks.append({
            "ox": 0.0,
            "oy": 0.0,
            "r0": float(rng.uniform(0.03, 0.14)),
            "dist": float(rng.uniform(0.45, 0.96)),
            "ang": ang,
            "curve": float(rng.uniform(-0.32, 0.32)),
            "t0": float(rng.uniform(0.0, 0.16)),
            "life": float(rng.uniform(0.48, 0.88)),
            "color": (1.75, 1.32, 0.58) if hot else (1.65, 0.62, 0.32),
            "thick": float(rng.uniform(1.8, 3.6)),
            "intensity": float(rng.uniform(1.3, 2.2)),
        })

    frames: list[np.ndarray] = []
    for i in range(n_frames):
        t = i / (n_frames - 1)
        hdr = np.zeros((h, w, 3), dtype=np.float32)

        if t < 0.95:
            # Stage 1: Blinding impact star + diagonal X-cleave + radial speedlines
            if t < 0.34:
                st = t / 0.34
                s_fade = (1.0 - st) ** 1.5
                x_slash = (
                    np.exp(-((x * 0.707 - y * 0.707) / 0.042) ** 2 * 2.5) * np.exp(-(r / 0.85) ** 2 * 1.4)
                    + np.exp(-((x * 0.707 + y * 0.707) / 0.036) ** 2 * 2.5) * np.exp(-(r / 0.78) ** 2 * 1.5)
                )
                rays = speed_rays * np.exp(-((r - (0.18 + 0.55 * st)) / 0.36) ** 2 * 1.8) * (r > 0.06)
                core = np.exp(-r * 6.5) * 1.8
                hdr += (
                    (core + x_slash * 1.35)[..., None] * np.array([1.75, 1.55, 1.18], dtype=np.float32)
                    + rays[..., None] * np.array([1.65, 1.05, 0.45], dtype=np.float32) * 1.25
                ) * s_fade

            # Stage 2: Fiery golden-crimson plasma crown
            if t < 0.72:
                pt = t / 0.72
                pe = 1.0 - (1.0 - pt) ** 2.7
                crown_r = (0.13 + 0.56 * pe) * (0.76 + 0.32 * np.abs(flare_noise))
                fire_rim = np.exp(-((r - crown_r * 0.86) / (0.080 * (1.0 - 0.35 * pt))) ** 2 * 2.0) * (r <= crown_r * 1.15)
                inner_glow = np.clip(1.0 - r / np.maximum(crown_r, 1e-4), 0.0, 1.0) ** 2.1
                pfade = (1.0 - pt) ** 1.35
                hdr += (
                    fire_rim[..., None] * np.array([1.65, 0.92, 0.32], dtype=np.float32) * 1.35
                    + inner_glow[..., None] * np.array([1.45, 0.48, 0.22], dtype=np.float32) * 0.95
                ) * pfade

            # Stage 3: Twin supersonic shockwaves
            for delay, r_max, col in (
                (0.02, 0.76, np.array([1.65, 1.28, 0.68], dtype=np.float32)),
                (0.14, 0.62, np.array([1.55, 0.62, 0.32], dtype=np.float32)),
            ):
                wt = (t - delay) / (0.90 - delay)
                if 0.0 < wt < 1.0:
                    we = 1.0 - (1.0 - wt) ** 2.8
                    wr = 0.08 + r_max * we + 0.022 * flare_noise * we
                    ww = 0.062 * (1.0 - 0.52 * wt)
                    wave = np.exp(-((r - wr) / np.maximum(ww, 1e-4)) ** 2 * 2.5)
                    erode = np.clip(1.15 + 0.4 * flare_noise - wt * 1.22, 0.0, 1.0)
                    hdr += wave[..., None] * col * (((1.0 - wt) ** 1.35) * erode)[..., None] * 1.25

        draw_sparks(hdr, sparks, t, w, h)
        hdr = add_bloom(hdr, sigma1=5.0, sigma2=18.0, w1=0.50, w2=0.30)
        frames.append(hdr_to_straight_rgba(hdr))

    frames[-1][:] = 0
    return frames


# ---------------------------------------------------------------------------
# 6. PROJECTILE ARROW (512x192, 20 frames) — aerodynamic physical bolt (+X)
# ---------------------------------------------------------------------------
def gen_projectile_arrow() -> list[np.ndarray]:
    w, h = 512, 192
    n_frames = 20
    x, y = make_grid(w, h)  # x in [-2.66, 2.66], y in [-1, 1]

    frames: list[np.ndarray] = []
    for i in range(n_frames):
        phase = (i / n_frames) * math.tau
        hdr = np.zeros((h, w, 3), dtype=np.float32)

        # Arrow shaft + blazing arrowhead positioned forward (+X ~ +1.15)
        in_shaft = (x >= -1.95) & (x <= 1.25)
        u_s = np.clip((x + 1.95) / 3.20, 0.0, 1.0)
        shaft_w = 0.032 + 0.035 * (u_s ** 1.8)
        shaft = np.where(in_shaft, np.exp(-(y / shaft_w) ** 2 * 2.8) * (u_s ** 0.7), 0.0)

        # V-shaped broadhead / supersonic wind cone at tip (+1.28, 0)
        dx_tip = 1.32 - x
        in_cone = (dx_tip >= -0.08) & (dx_tip <= 1.65)
        cone_y = 0.035 + np.maximum(0.0, dx_tip) * 0.24
        cone = np.where(
            in_cone,
            np.exp(-((np.abs(y) - cone_y) / 0.042) ** 2 * 2.4) * np.exp(-np.maximum(0.0, dx_tip) * 1.45),
            0.0,
        )

        # Helical slipstream ribbons pulsing along wake
        hel1_y = np.sin(x * 3.6 - phase) * (0.06 + 0.16 * (1.0 - u_s))
        hel2_y = -hel1_y
        wake_u = np.clip((x + 2.35) / 3.5, 0.0, 1.0)
        wake_mask = np.where((x >= -2.35) & (x <= 1.15), np.maximum(0.0, np.sin(wake_u * math.pi)) ** 0.75, 0.0)
        ribbon = (
            np.exp(-((y - hel1_y) / 0.048) ** 2 * 2.2)
            + np.exp(-((y - hel2_y) / 0.048) ** 2 * 2.2)
        ) * wake_mask * 0.55

        tip_glow = np.exp(-np.hypot((x - 1.22) * 0.85, y * 1.8) * 5.2)

        hdr += shaft[..., None] * np.array([1.45, 1.42, 1.32], dtype=np.float32) * 1.35
        hdr += cone[..., None] * np.array([0.95, 1.18, 1.45], dtype=np.float32) * 1.05
        hdr += ribbon[..., None] * np.array([0.85, 1.05, 1.28], dtype=np.float32) * 0.85
        hdr += tip_glow[..., None] * np.array([1.65, 1.58, 1.38], dtype=np.float32) * 1.3

        hdr = add_bloom(hdr, sigma1=3.5, sigma2=11.0, w1=0.45, w2=0.24)
        frames.append(hdr_to_straight_rgba(hdr))

    return frames


# ---------------------------------------------------------------------------
# 7. PROJECTILE SPELL (512x256, 24 frames) — neutral white-silver arcane comet (+X)
#    Neutral white luminance so Sequencer .tint(hex) colors it to ANY element!
# ---------------------------------------------------------------------------
def gen_projectile_spell() -> list[np.ndarray]:
    w, h = 512, 256
    n_frames = 24
    x, y = make_grid(w, h)  # x in [-2, 2], y in [-1, 1]

    frames: list[np.ndarray] = []
    for i in range(n_frames):
        phase = (i / n_frames) * math.tau
        hdr = np.zeros((h, w, 3), dtype=np.float32)

        # Comet head at (+0.88, 0)
        hx, hy = x - 0.88, y
        hr = np.hypot(hx * 0.9, hy * 1.15)
        ha = np.arctan2(hy, hx)
        swirl = 0.5 + 0.5 * np.sin(ha * 4.0 - hr * 9.0 + phase * 2.0)
        head_core = np.exp(-hr * 5.4) * 1.75
        head_corona = np.exp(-hr * 2.7) * (0.65 + 0.55 * swirl) * 1.1

        # Spiraling comet tail trailing to -1.85
        in_tail = (x >= -1.88) & (x <= 0.95)
        u_t = np.clip((x + 1.88) / 2.83, 0.0, 1.0)
        env = np.where(in_tail, (u_t ** 1.15) * (1.0 - 0.15 * (1.0 - u_t)), 0.0)

        w1 = np.sin(x * 4.5 - phase * 2.0) * (0.24 * (1.0 - u_t * 0.75))
        w2 = np.sin(x * 6.2 - phase * 3.0 + 2.1) * (0.17 * (1.0 - u_t * 0.7))
        tail_core = np.exp(-(y / (0.09 + 0.08 * u_t)) ** 2 * 2.4) * env
        strand1 = np.exp(-((y - w1) / 0.065) ** 2 * 2.4) * env
        strand2 = np.exp(-((y - w2) / 0.055) ** 2 * 2.4) * env

        # Sparkling motes drifting backward in the wake
        mote = np.zeros((h, w), dtype=np.float32)
        for m in range(10):
            mu = ((m / 10.0) - (i / n_frames)) % 1.0
            mx = 0.85 - mu * 2.45
            my = math.sin(m * 2.3 + mu * 6.0) * (0.05 + 0.22 * mu)
            mr = np.hypot(x - mx, y - my)
            mote += np.exp(-mr * 18.0) * (1.0 - mu) * 1.25

        lum = head_core + head_corona + tail_core * 1.15 + (strand1 + strand2) * 0.78 + mote
        # Pure neutral white-silver so .tint() maps cleanly to fire, force, necrotic, cold, lightning, etc.
        hdr += lum[..., None] * np.array([1.0, 1.0, 1.0], dtype=np.float32)

        hdr = add_bloom(hdr, sigma1=4.0, sigma2=13.0, w1=0.46, w2=0.28)
        frames.append(hdr_to_straight_rgba(hdr))

    return frames


# ---------------------------------------------------------------------------
# 8. SPELL IMPACT (512x512, 26 frames) — neutral white-silver elemental burst
#    Designed for .tint(damageColor) across all magical damage types!
# ---------------------------------------------------------------------------
def gen_spell_impact() -> list[np.ndarray]:
    w = h = 512
    n_frames = 26
    x, y = make_grid(w, h)
    r = np.hypot(x, y)
    theta = np.arctan2(y, x)
    arc_noise = angular_noise(theta, seed=808, freqs=(5, 12, 21, 34))

    rng = np.random.default_rng(808)
    sparks = []
    for _ in range(36):
        ang = float(rng.uniform(-math.pi, math.pi))
        sparks.append({
            "ox": 0.0,
            "oy": 0.0,
            "r0": float(rng.uniform(0.03, 0.12)),
            "dist": float(rng.uniform(0.38, 0.88)),
            "ang": ang,
            "curve": float(rng.uniform(-0.55, 0.55)),
            "t0": float(rng.uniform(0.0, 0.14)),
            "life": float(rng.uniform(0.45, 0.86)),
            "color": (1.55, 1.55, 1.55),
            "thick": float(rng.uniform(1.6, 3.0)),
            "intensity": float(rng.uniform(1.1, 1.85)),
        })

    frames: list[np.ndarray] = []
    for i in range(n_frames):
        t = i / (n_frames - 1)
        hdr = np.zeros((h, w, 3), dtype=np.float32)

        if t < 0.94:
            # Arcane sigil / star burst in early frames
            if t < 0.44:
                st = t / 0.44
                se = 1.0 - (1.0 - st) ** 2.6
                sigil_r = 0.22 + 0.42 * se
                poly = np.abs(np.cos(theta * 6.0 + st * 1.4)) ** 10
                sigil = np.exp(-((r - sigil_r) / 0.045) ** 2 * 2.5) * (0.55 + 0.75 * poly)
                core = np.exp(-r * 6.0) * 1.65
                hdr += (core + sigil * 1.35)[..., None] * ((1.0 - st) ** 1.45)

            # Swirling arcane tendrils + shockwave
            wt = t / 0.90
            if wt < 1.0:
                we = 1.0 - (1.0 - wt) ** 2.5
                swirl_ang = theta + (1.0 - r) * 2.8 - t * 3.2
                tendrils = (0.5 + 0.5 * np.sin(swirl_ang * 7.0 + arc_noise * 1.4)) ** 2.2
                ring_r = 0.12 + 0.64 * we + 0.032 * arc_noise * we
                ring = np.exp(-((r - ring_r) / (0.08 * (1.0 - 0.4 * wt))) ** 2 * 2.2)
                nebula = np.exp(-((r - ring_r * 0.72) / 0.22) ** 2 * 1.6) * tendrils
                erode = np.clip(1.15 + 0.42 * arc_noise - wt * 1.2, 0.0, 1.0)
                fade = ((1.0 - wt) ** 1.35) * erode
                hdr += (ring * 1.35 + nebula * 0.85)[..., None] * fade[..., None]

        draw_sparks(hdr, sparks, t, w, h)
        hdr = add_bloom(hdr, sigma1=4.5, sigma2=15.0, w1=0.48, w2=0.28)
        frames.append(hdr_to_straight_rgba(hdr))

    frames[-1][:] = 0
    return frames


# ---------------------------------------------------------------------------
# 9. MUZZLE FLASH (512x320, 20 frames) — firearm muzzle blast facing +X
# ---------------------------------------------------------------------------
def gen_muzzle_flash() -> list[np.ndarray]:
    w, h = 512, 320
    n_frames = 20
    x, y = make_grid(w, h)  # x in [-1.6, 1.6], y in [-1, 1]
    ox, oy = -0.68, 0.0
    dx, dy = x - ox, y - oy
    r = np.hypot(dx, dy)
    theta = np.arctan2(dy, dx)
    cone_noise = angular_noise(theta, seed=909, freqs=(6, 13, 23, 37))

    rng = np.random.default_rng(909)
    sparks = []
    for _ in range(34):
        ang = float(rng.uniform(-0.68, 0.68))
        sparks.append({
            "ox": ox + 0.06,
            "oy": float(rng.uniform(-0.04, 0.04)),
            "r0": float(rng.uniform(0.02, 0.12)),
            "dist": float(rng.uniform(0.55, 1.85)),
            "ang": ang,
            "curve": float(rng.uniform(-0.18, 0.18)),
            "t0": float(rng.uniform(0.0, 0.10)),
            "life": float(rng.uniform(0.35, 0.85)),
            "color": (1.8, 1.25, 0.52),
            "thick": float(rng.uniform(1.5, 2.8)),
            "intensity": float(rng.uniform(1.2, 2.1)),
        })

    frames: list[np.ndarray] = []
    for i in range(n_frames):
        t = i / (n_frames - 1)
        hdr = np.zeros((h, w, 3), dtype=np.float32)

        if t < 0.94:
            # 1) Blinding muzzle flash star + forward jet cone (first ~40% of clip)
            if t < 0.46:
                ft = t / 0.46
                ffade = (1.0 - ft) ** 1.7
                # Forward flame jet along +X
                in_fwd = dx >= -0.08
                jet_len = 0.72 + 0.95 * (1.0 - (1.0 - min(1.0, ft * 1.4)) ** 2.4)
                jet_u = np.clip(dx / max(jet_len, 0.1), 0.0, 1.0)
                jet_w = 0.06 + 0.24 * np.sin(jet_u * math.pi * 0.85)
                jet = np.where(
                    in_fwd & (dx <= jet_len),
                    np.exp(-((dy) / np.maximum(jet_w, 1e-4)) ** 2 * 2.2) * (1.0 - jet_u) ** 0.75,
                    0.0,
                )
                # Sideways baffle vents (+-85 deg)
                baffle = (
                    np.exp(-((np.abs(theta) - 1.38) / 0.19) ** 2 * 2.5)
                    * np.exp(-r * 2.9)
                    * (0.75 + 0.35 * np.abs(cone_noise))
                )
                core = np.exp(-np.hypot(dx * 0.9, dy * 1.3) * 5.2) * 1.9
                hdr += (
                    (core + jet * 1.55)[..., None] * np.array([1.75, 1.48, 0.92], dtype=np.float32)
                    + (jet * 0.85 + baffle * 1.25)[..., None] * np.array([1.65, 0.78, 0.22], dtype=np.float32)
                ) * ffade

            # 2) Drifting warm gunpowder smoke plume expanding forward
            st = max(0.0, (t - 0.04) / 0.90)
            if 0.0 < st < 1.0:
                se = 1.0 - (1.0 - st) ** 2.1
                smoke_cx = ox + 0.28 + 0.88 * se
                sx = (x - smoke_cx) / (0.34 + 0.46 * se)
                sy = y / (0.20 + 0.32 * se)
                sr = np.hypot(sx, sy)
                swirl = 0.55 + 0.45 * np.sin(theta * 5.0 + sr * 4.5 - st * 3.0 + cone_noise)
                smoke = np.exp(-(sr ** 2) * 1.65) * swirl
                sfade = ((1.0 - st) ** 1.35) * min(1.0, st * 7.0) * 0.52
                hdr += smoke[..., None] * np.array([0.92, 0.78, 0.65], dtype=np.float32) * sfade

        draw_sparks(hdr, sparks, t, w, h, aspect_x=w / h)
        hdr = add_bloom(hdr, sigma1=4.0, sigma2=13.0, w1=0.45, w2=0.25)
        frames.append(hdr_to_straight_rgba(hdr))

    frames[-1][:] = 0
    return frames


# ---------------------------------------------------------------------------
# 10. BULLET TRACER (640x160, 16 frames) — high-velocity ballistic tracer (+X)
# ---------------------------------------------------------------------------
def gen_bullet_tracer() -> list[np.ndarray]:
    w, h = 640, 160
    n_frames = 16
    x, y = make_grid(w, h)  # x in [-4.0, 4.0], y in [-1, 1]
    aspect_x = w / h  # 4.0

    frames: list[np.ndarray] = []
    for i in range(n_frames):
        t = i / (n_frames - 1)
        hdr = np.zeros((h, w, 3), dtype=np.float32)

        if t < 0.92:
            # Bullet front sweeps left-to-right almost instantaneously in first 18% of frames
            head_u = min(1.0, t / 0.18)
            head_x = -aspect_x * 0.96 + head_u * (aspect_x * 1.94)
            # Tail catches up smoothly
            tail_u = max(0.0, (t - 0.08) / 0.78)
            tail_x = -aspect_x * 0.96 + (tail_u ** 1.15) * (aspect_x * 1.84)

            in_span = (x >= tail_x) & (x <= head_x)
            span_len = max(0.15, head_x - tail_x)
            u = np.clip((x - tail_x) / span_len, 0.0, 1.0)

            # Razor-thin white-hot core + wider warm amber vapor trail + subtle shock ripples
            rip = 0.88 + 0.12 * np.sin(x * 9.0 - t * 28.0)
            core_w = (0.024 + 0.026 * (u ** 1.2)) * (1.0 - 0.35 * t)
            halo_w = (0.085 + 0.085 * (1.0 - u * 0.4)) * (1.0 + 0.35 * t)
            core = np.where(in_span, np.exp(-((y) / np.maximum(core_w, 1e-4)) ** 2 * 2.6) * (u ** 1.15), 0.0)
            halo = np.where(in_span, np.exp(-((y) / np.maximum(halo_w, 1e-4)) ** 2 * 1.9) * rip * (u ** 0.95), 0.0)

            # Leading supersonic bullet tip flare
            tip_glow = np.exp(-np.hypot((x - head_x) * 0.7, y * 1.9) * 5.0) * (1.0 - min(1.0, max(0.0, (t - 0.22) / 0.25)))
            fade = (1.0 - max(0.0, (t - 0.12) / 0.80)) ** 1.35

            hdr += core[..., None] * np.array([1.9, 1.78, 1.45], dtype=np.float32) * (1.45 * fade)
            hdr += halo[..., None] * np.array([1.45, 0.88, 0.34], dtype=np.float32) * (0.85 * fade)
            hdr += tip_glow[..., None] * np.array([1.9, 1.65, 1.05], dtype=np.float32) * 1.5

        hdr = add_bloom(hdr, sigma1=3.2, sigma2=10.0, w1=0.45, w2=0.25)
        frames.append(hdr_to_straight_rgba(hdr))

    frames[-1][:] = 0
    return frames


# ---------------------------------------------------------------------------
# 10b. MISFIRE PUFF (320x256, 20 frames) — tiny primer spark + curling smoke
# ---------------------------------------------------------------------------
def gen_misfire_puff() -> list[np.ndarray]:
    w, h = 320, 256
    n_frames = 20
    x, y = make_grid(w, h)  # x in [-1.25, 1.25], y in [-1, 1]
    ox, oy = -0.52, 0.0
    dx, dy = x - ox, y - oy
    r = np.hypot(dx, dy)
    theta = np.arctan2(dy, dx)
    puff_noise = angular_noise(theta, seed=1010, freqs=(4, 9, 15))

    rng = np.random.default_rng(1010)
    sparks = []
    for _ in range(12):
        ang = float(rng.uniform(-0.95, 0.95))
        sparks.append({
            "ox": ox + 0.04,
            "oy": float(rng.uniform(-0.04, 0.04)),
            "r0": 0.02,
            "dist": float(rng.uniform(0.22, 0.58)),
            "ang": ang,
            "curve": float(rng.uniform(-0.55, 0.25)),
            "t0": float(rng.uniform(0.0, 0.08)),
            "life": float(rng.uniform(0.25, 0.52)),
            "color": (1.6, 0.85, 0.32),
            "thick": float(rng.uniform(1.2, 2.0)),
            "intensity": float(rng.uniform(0.85, 1.4)),
        })

    frames: list[np.ndarray] = []
    for i in range(n_frames):
        t = i / (n_frames - 1)
        hdr = np.zeros((h, w, 3), dtype=np.float32)

        if t < 0.94:
            # Tiny primer spark at t < 0.28
            if t < 0.28:
                ft = t / 0.28
                spark = np.exp(-r * 8.5) * 1.15 * ((1.0 - ft) ** 1.6)
                hdr += spark[..., None] * np.array([1.7, 1.05, 0.42], dtype=np.float32)

            # Lazy curling grey-blue smoke wisp
            st = max(0.0, (t - 0.05) / 0.88)
            if 0.0 < st < 1.0:
                se = 1.0 - (1.0 - st) ** 1.8
                cx = ox + 0.14 + 0.52 * se
                cy = -0.18 * (se ** 1.2)
                sr = np.hypot((x - cx) / (0.20 + 0.32 * se), (y - cy) / (0.18 + 0.28 * se))
                wisp = 0.6 + 0.4 * np.sin(theta * 4.0 + sr * 5.0 - st * 4.0 + puff_noise)
                smoke = np.exp(-(sr ** 2) * 1.8) * wisp
                sfade = ((1.0 - st) ** 1.25) * min(1.0, st * 6.0) * 0.58
                hdr += smoke[..., None] * np.array([0.78, 0.82, 0.88], dtype=np.float32) * sfade

        draw_sparks(hdr, sparks, t, w, h, aspect_x=w / h)
        hdr = add_bloom(hdr, sigma1=3.0, sigma2=9.0, w1=0.35, w2=0.18)
        frames.append(hdr_to_straight_rgba(hdr))

    frames[-1][:] = 0
    return frames


# ---------------------------------------------------------------------------
# 10c. GUN SMOKE (256x256, 24 frames) — lingering curling barrel smoke wisp
# ---------------------------------------------------------------------------
def gen_gun_smoke() -> list[np.ndarray]:
    w = h = 256
    n_frames = 24
    x, y = make_grid(w, h)  # [-1, 1] x [-1, 1]

    frames: list[np.ndarray] = []
    for i in range(n_frames):
        t = i / (n_frames - 1)
        hdr = np.zeros((h, w, 3), dtype=np.float32)

        if t < 0.96:
            # Thin curling smoke ribbon drifting upward (-Y) and slightly forward (+X)
            fade_in = min(1.0, t / 0.14)
            fade_out = (1.0 - max(0.0, (t - 0.18) / 0.78)) ** 1.4
            alpha_env = fade_in * fade_out

            rise = 0.08 + 0.78 * (1.0 - (1.0 - t) ** 1.5)
            # Spine runs from origin (-0.15, 0.35) upward to (-0.15 + 0.25*t, 0.35 - rise)
            v = np.clip((0.36 - y) / max(rise, 0.08), 0.0, 1.0)
            in_rib = (y <= 0.38) & (y >= 0.36 - rise - 0.06)
            spine_x = -0.15 + 0.16 * v + np.sin(v * 6.5 - t * 5.2) * (0.04 + 0.10 * v)
            width = 0.055 + 0.16 * (v ** 1.15)
            ribbon = np.where(
                in_rib,
                np.exp(-((x - spine_x) / np.maximum(width, 1e-4)) ** 2 * 1.9) * np.maximum(0.0, np.sin(v * math.pi)) ** 0.55,
                0.0,
            )
            wisp_mod = 0.72 + 0.28 * np.sin((x * 9.0 + y * 7.0) - t * 6.0)
            smoke = ribbon * wisp_mod * alpha_env * 0.52
            hdr += smoke[..., None] * np.array([0.82, 0.85, 0.90], dtype=np.float32)

        hdr = add_bloom(hdr, sigma1=2.6, sigma2=7.5, w1=0.30, w2=0.14)
        frames.append(hdr_to_straight_rgba(hdr))

    frames[-1][:] = 0
    return frames


# ---------------------------------------------------------------------------
# 10d. BLOOD SPRAY VARIANTS (512x320, 28 frames) — neutral white-alpha exit spray (+X)
#      Rendered in normal blend mode with .tint(bloodColor) for any creature blood!
# ---------------------------------------------------------------------------
def gen_blood_spray(
    seed: int = 1004,
    cone_span: float = 0.54,
    skew: float = 0.0,
    drop_count: int = 52,
    mist_weight: float = 0.92,
    min_rad: float = 0.022,
    max_rad: float = 0.068,
) -> list[np.ndarray]:
    w, h = 512, 320
    n_frames = 28
    x, y = make_grid(w, h)  # x in [-1.6, 1.6], y in [-1, 1]
    ox, oy = -0.98, 0.0
    dx, dy = x - ox, y - oy
    r = np.hypot(dx, dy)
    theta = np.arctan2(dy, dx)
    spray_noise = angular_noise(theta, seed=seed, freqs=(7, 15, 29, 43))

    rng = np.random.default_rng(seed)
    drops = []
    for _ in range(drop_count):
        ang = skew + float(rng.uniform(-cone_span, cone_span))
        drops.append({
            "ox": ox + float(rng.uniform(0.0, 0.16)),
            "oy": float(rng.uniform(-0.09, 0.09)),
            "dist": float(rng.uniform(0.50, 2.30)),
            "ang": ang,
            "grav": float(rng.uniform(0.06, 0.30)),
            "t0": float(rng.uniform(0.0, 0.11)),
            "life": float(rng.uniform(0.42, 0.94)),
            "rad": float(rng.uniform(min_rad, max_rad)),
            "stretch": float(rng.uniform(1.7, 4.1)),
        })

    frames: list[np.ndarray] = []
    for i in range(n_frames):
        t = i / (n_frames - 1)
        alpha_buf = np.zeros((h, w), dtype=np.float32)

        if t < 0.95:
            # 1) Directional arterial mist / burst cone at exit wound
            mt = min(1.0, t / 0.72)
            me = 1.0 - (1.0 - mt) ** 2.3
            cone_mask = np.clip(1.0 - (np.abs(theta - skew) / cone_span) ** 2.2, 0.0, 1.0)
            cone_len = 0.25 + 1.55 * me
            radial = np.exp(-((r / max(cone_len, 0.08)) ** 1.7) * 2.1)
            streaks = (0.55 + 0.45 * np.sin(theta * 18.0 + spray_noise * 1.8)) ** 1.4
            mist_fade = min(1.0, t * 10.0) * ((1.0 - mt) ** 1.25)
            alpha_buf += radial * cone_mask * streaks * mist_fade * mist_weight

            # 2) Crisp ballistic blood droplets flying outward with drag + slight gravity
            for d in drops:
                u = (t - d["t0"]) / d["life"]
                if u <= 0.0 or u >= 1.0:
                    continue
                ease = 1.0 - (1.0 - u) ** 2.4
                ca, sa = math.cos(d["ang"]), math.sin(d["ang"])
                cx = d["ox"] + ca * d["dist"] * ease
                cy = d["oy"] + sa * d["dist"] * ease + d["grav"] * (u * u)
                # Local coords aligned with droplet flight vector
                lx = (x - cx) * ca + (y - cy) * sa
                ly = -(x - cx) * sa + (y - cy) * ca
                elong = d["stretch"] * (1.0 - 0.55 * u)
                ell = np.hypot(lx / max(d["rad"] * elong, 1e-4), ly / max(d["rad"], 1e-4))
                drop_a = np.clip(1.35 - ell * 1.15, 0.0, 1.0) ** 1.6
                dfade = min(1.0, u * 8.0) * ((1.0 - u) ** 0.85)
                alpha_buf = np.maximum(alpha_buf, drop_a * dfade * 0.96)

        # Edge guard to avoid clipping
        yy = np.abs(np.linspace(-1.0, 1.0, h, dtype=np.float32))[:, None]
        xx = np.abs(np.linspace(-1.0, 1.0, w, dtype=np.float32))[None, :]
        edge_d = np.maximum(xx, yy)
        guard = np.clip((0.98 - edge_d) / 0.10, 0.0, 1.0) ** 1.4
        alpha = np.clip(alpha_buf * guard, 0.0, 1.0)

        out = np.zeros((h, w, 4), dtype=np.uint8)
        # Pure neutral white-grey with rich straight alpha so .tint(bloodColor) dyes it cleanly
        val = np.where(alpha > 0.002, 245, 0).astype(np.uint8)
        out[..., 0] = val
        out[..., 1] = val
        out[..., 2] = val
        out[..., 3] = np.round(alpha * 255.0).astype(np.uint8)
        frames.append(out)

    frames[-1][:] = 0
    return frames


# ---------------------------------------------------------------------------
# 11. GUN IMPACT (512x512, 22 frames) — sharp ballistic spark & shockwave
# ---------------------------------------------------------------------------
def gen_gun_impact() -> list[np.ndarray]:
    w = h = 512
    n_frames = 22
    x, y = make_grid(w, h)
    r = np.hypot(x, y)
    theta = np.arctan2(y, x)
    flare_noise = angular_noise(theta, seed=1101, freqs=(7, 13, 23, 37))

    rng = np.random.default_rng(1101)
    sparks = []
    for _ in range(36):
        ang = float(rng.uniform(-math.pi, math.pi))
        hot = rng.random() < 0.65
        sparks.append({
            "ox": 0.0,
            "oy": 0.0,
            "r0": float(rng.uniform(0.02, 0.10)),
            "dist": float(rng.uniform(0.36, 0.92)),
            "ang": ang,
            "curve": float(rng.uniform(-0.28, 0.28)),
            "t0": float(rng.uniform(0.0, 0.10)),
            "life": float(rng.uniform(0.38, 0.85)),
            "color": (1.85, 1.45, 0.68) if hot else (1.75, 0.82, 0.28),
            "thick": float(rng.uniform(1.6, 3.0)),
            "intensity": float(rng.uniform(1.3, 2.2)),
        })

    frames: list[np.ndarray] = []
    for i in range(n_frames):
        t = i / (n_frames - 1)
        hdr = np.zeros((h, w, 3), dtype=np.float32)

        if t < 0.94:
            # High-energy impact flash star
            if t < 0.42:
                st = t / 0.42
                sfade = (1.0 - st) ** 1.65
                star = (np.abs(np.cos(theta * 4.0 + 0.2)) ** 18 + 0.5 * np.abs(np.cos(theta * 7.0)) ** 22)
                core = np.exp(-r * 6.8) * 1.9 + np.exp(-r * 3.1) * star * 1.25
                hdr += core[..., None] * np.array([1.85, 1.42, 0.78], dtype=np.float32) * sfade

            # Concussive ballistic shockwave ring
            wt = t / 0.85
            if wt < 1.0:
                we = 1.0 - (1.0 - wt) ** 2.7
                wr = 0.09 + 0.65 * we + 0.02 * flare_noise * we
                ww = 0.058 * (1.0 - 0.5 * wt)
                ring = np.exp(-((r - wr) / max(ww, 1e-4)) ** 2 * 2.4)
                erode = np.clip(1.12 + 0.38 * flare_noise - wt * 1.18, 0.0, 1.0)
                rfade = ((1.0 - wt) ** 1.35) * erode
                hdr += ring[..., None] * np.array([1.65, 1.05, 0.42], dtype=np.float32) * (1.3 * rfade)[..., None]

        draw_sparks(hdr, sparks, t, w, h)
        hdr = add_bloom(hdr, sigma1=4.2, sigma2=14.0, w1=0.46, w2=0.26)
        frames.append(hdr_to_straight_rgba(hdr))

    frames[-1][:] = 0
    return frames


# ---------------------------------------------------------------------------
# 12. SLASH ARC 2 (512x512, 24 frames) — wide razor crescent with twin wind scars
# ---------------------------------------------------------------------------
def gen_slash_arc_2() -> list[np.ndarray]:
    w = h = 512
    n_frames = 24
    x, y = make_grid(w, h)
    cx, cy = -0.22, 0.0
    dx, dy = x - cx, y - cy
    r = np.hypot(dx, dy)
    theta = np.arctan2(dy, dx)
    wisp = angular_noise(theta, seed=112, freqs=(7, 15, 25, 41))

    rng = np.random.default_rng(112)
    sparks = []
    for _ in range(28):
        ang = float(rng.uniform(-1.35, 1.35))
        sparks.append({
            "ox": cx + math.cos(ang) * 0.64,
            "oy": cy + math.sin(ang) * 0.64,
            "r0": 0.0,
            "dist": float(rng.uniform(0.20, 0.50)),
            "ang": ang + float(rng.uniform(-0.45, 0.45)),
            "curve": float(rng.uniform(-0.35, 0.35)),
            "t0": float(rng.uniform(0.03, 0.20)),
            "life": float(rng.uniform(0.42, 0.76)),
            "color": (1.55, 1.35, 0.98),
            "thick": float(rng.uniform(1.6, 2.9)),
            "intensity": float(rng.uniform(1.1, 1.9)),
        })

    frames: list[np.ndarray] = []
    for i in range(n_frames):
        t = i / (n_frames - 1)
        hdr = np.zeros((h, w, 3), dtype=np.float32)

        if t < 0.94:
            # Reverse-to-forward wide crescent with twin wake ribbons
            sweep_u = min(1.0, t / 0.30)
            head_ease = 1.0 - pow(1.0 - sweep_u, 3.4)
            tail_u = max(0.0, (t - 0.06) / 0.74)
            tail_ease = tail_u ** 1.4

            a_start = 1.48 - 2.65 * tail_ease
            a_end = 1.48 - 2.98 * head_ease
            if a_start > a_end + 0.02:
                span = a_start - a_end
                u_arc = (a_start - theta) / max(span, 1e-4)
                in_arc = (u_arc >= 0.0) & (u_arc <= 1.0)
                u_c = np.clip(u_arc, 0.0, 1.0)
                profile = np.where(in_arc, np.maximum(0.0, np.sin(u_c * math.pi)) ** 0.60, 0.0)
                lead = np.where(in_arc, u_c ** 1.8, 0.0)

                base_r = 0.72 + 0.12 * t + 0.022 * wisp * t
                half_thick = (0.095 * (1.0 - 0.60 * t)) * (0.30 + 0.92 * profile)
                rd1 = np.abs(r - base_r) / np.maximum(half_thick, 1e-4)
                core1 = np.exp(-(rd1 ** 2) * 3.0) * profile
                aura1 = np.exp(-(rd1 ** 2) * 0.78) * profile

                wake_r = base_r - 0.15 - 0.03 * t
                rd2 = np.abs(r - wake_r) / np.maximum(half_thick * 0.58, 1e-4)
                wake = np.exp(-(rd2 ** 2) * 2.8) * profile * max(0.0, 1.0 - t * 1.35)

                dissolve = max(0.0, 1.0 - max(0.0, (t - 0.44) / 0.50) ** 1.45)
                erode = np.clip(1.0 + 0.38 * wisp - max(0.0, t - 0.50) * 1.85, 0.0, 1.0)
                energy = dissolve * erode

                col_aura = np.array([0.70, 0.88, 1.18], dtype=np.float32)
                col_core = np.array([1.60, 1.62, 1.68], dtype=np.float32)
                hdr += (aura1[..., None] * col_aura * 0.88 + core1[..., None] * col_core * (1.2 + 0.6 * lead[..., None])) * energy[..., None]
                hdr += wake[..., None] * np.array([0.92, 1.04, 1.25], dtype=np.float32) * 0.72 * dissolve

        draw_sparks(hdr, sparks, t, w, h)
        hdr = add_bloom(hdr, sigma1=4.5, sigma2=15.0, w1=0.48, w2=0.26)
        frames.append(hdr_to_straight_rgba(hdr))

    frames[-1][:] = 0
    return frames


# ---------------------------------------------------------------------------
# 13. PARRY CLASH (512x512, 22 frames) — crossed steel sparks & shockflash
# ---------------------------------------------------------------------------
def gen_parry_clash() -> list[np.ndarray]:
    w = h = 512
    n_frames = 22
    x, y = make_grid(w, h)
    r = np.hypot(x, y)
    theta = np.arctan2(y, x)
    ray_noise = angular_noise(theta, seed=414, freqs=(8, 17, 29, 43))

    rng = np.random.default_rng(414)
    sparks = []
    for _ in range(44):
        ang = float(rng.uniform(-math.pi, math.pi))
        sparks.append({
            "ox": 0.0,
            "oy": 0.0,
            "r0": float(rng.uniform(0.02, 0.10)),
            "dist": float(rng.uniform(0.36, 0.94)),
            "ang": ang,
            "curve": float(rng.uniform(-0.32, 0.32)),
            "t0": float(rng.uniform(0.0, 0.12)),
            "life": float(rng.uniform(0.38, 0.82)),
            "color": (1.65, 1.38, 0.82) if _ % 3 != 0 else (1.45, 1.55, 1.75),
            "thick": float(rng.uniform(1.4, 2.8)),
            "intensity": float(rng.uniform(1.2, 2.1)),
        })

    frames: list[np.ndarray] = []
    for i in range(n_frames):
        t = i / (n_frames - 1)
        hdr = np.zeros((h, w, 3), dtype=np.float32)

        if t < 0.92:
            # 1) Crossed steel-blade flash (two oblique X lines through origin)
            ft = min(1.0, t / 0.45)
            decay = max(0.0, 1.0 - max(0.0, (t - 0.06) / 0.48))
            f_amp = math.sin(min(1.0, t / 0.14) * math.pi * 0.5) * (decay ** 1.65)
            for slope_ang, len_k in ((0.64, 0.72), (-0.72, 0.66)):
                ca, sa = math.cos(slope_ang), math.sin(slope_ang)
                u = x * ca + y * sa
                v = -x * sa + y * ca
                slash = np.exp(-((v / 0.024) ** 2)) * np.exp(-((u / (0.28 + 0.46 * ft * len_k)) ** 2))
                hdr += slash[..., None] * np.array([1.65, 1.50, 1.15], dtype=np.float32) * (1.35 * f_amp)

            # 2) Sharp central starburst & crisp metallic ring
            core = np.exp(-r * 7.8) * (1.0 - min(1.0, t / 0.42)) ** 1.35
            rays = (np.abs(np.cos(theta * 2.0 + 0.3)) ** 14 + np.abs(np.sin(theta * 3.0)) ** 12) * np.exp(-r * 3.6)
            hdr += (core * 1.75 + rays * 0.85 * f_amp)[..., None] * np.array([1.55, 1.32, 0.90], dtype=np.float32)

            rt = t / 0.58
            if rt < 1.0:
                re = 1.0 - (1.0 - rt) ** 2.6
                rr = 0.08 + 0.56 * re + 0.02 * ray_noise * re
                ring = np.exp(-((r - rr) / (0.042 * (1.0 - 0.4 * rt))) ** 2 * 2.6) * ((1.0 - rt) ** 1.45)
                hdr += ring[..., None] * np.array([1.45, 1.25, 0.85], dtype=np.float32) * 1.15

        draw_sparks(hdr, sparks, t, w, h)
        hdr = add_bloom(hdr, sigma1=4.0, sigma2=13.0, w1=0.48, w2=0.26)
        frames.append(hdr_to_straight_rgba(hdr))

    frames[-1][:] = 0
    return frames


# ---------------------------------------------------------------------------
# 14. GROUND DUST (512x512, 26 frames) — radial dust puff + stone/dirt chips
# ---------------------------------------------------------------------------
def gen_ground_dust() -> list[np.ndarray]:
    w = h = 512
    n_frames = 26
    x, y = make_grid(w, h)
    r = np.hypot(x, y)
    theta = np.arctan2(y, x)
    puff_noise = angular_noise(theta, seed=525, freqs=(4, 9, 15, 24))

    rng = np.random.default_rng(525)
    puffs = []
    for k in range(14):
        ang = (k / 14.0) * 2.0 * math.pi + float(rng.uniform(-0.18, 0.18))
        puffs.append({
            "ang": ang,
            "dist": float(rng.uniform(0.32, 0.72)),
            "rad": float(rng.uniform(0.14, 0.28)),
            "tone": float(rng.uniform(0.55, 0.82)),
        })
    chips = []
    for _ in range(28):
        chips.append({
            "ang": float(rng.uniform(-math.pi, math.pi)),
            "r0": float(rng.uniform(0.05, 0.16)),
            "dist": float(rng.uniform(0.35, 0.88)),
            "rad": float(rng.uniform(0.015, 0.036)),
            "life": float(rng.uniform(0.45, 0.90)),
        })

    frames: list[np.ndarray] = []
    for i in range(n_frames):
        t = i / (n_frames - 1)
        rgb = np.zeros((h, w, 3), dtype=np.float32)
        alpha_map = np.zeros((h, w), dtype=np.float32)

        if t < 0.95:
            exp_u = 1.0 - (1.0 - min(1.0, t / 0.85)) ** 2.3
            fade_in = min(1.0, t / 0.10)
            fade_out = (1.0 - max(0.0, (t - 0.16) / 0.79)) ** 1.45
            env = fade_in * fade_out

            # Soft radial dust ring
            ring_r = 0.14 + 0.56 * exp_u + 0.05 * puff_noise * exp_u
            ring_w = 0.11 + 0.14 * exp_u
            ring = np.exp(-((r - ring_r) / ring_w) ** 2 * 1.7) * env * 0.58
            alpha_map = np.maximum(alpha_map, ring)
            dust_col = np.array([0.78, 0.73, 0.65], dtype=np.float32)
            rgb += ring[..., None] * dust_col

            # Billowing dust lobes around circumference
            for pf in puffs:
                px = math.cos(pf["ang"]) * (0.08 + pf["dist"] * exp_u)
                py = math.sin(pf["ang"]) * (0.08 + pf["dist"] * exp_u)
                pr = np.hypot(x - px, y - py)
                rad = pf["rad"] * (0.45 + 0.85 * exp_u)
                lobe = np.exp(-((pr / max(rad, 1e-4)) ** 2) * 2.1) * env * 0.52
                alpha_map = np.maximum(alpha_map, lobe)
                rgb += lobe[..., None] * (dust_col * pf["tone"] * 0.65)

            # Scattered dirt/stone chips flying outward
            for ch in chips:
                u = min(1.0, t / ch["life"])
                if u >= 1.0:
                    continue
                ease_u = 1.0 - (1.0 - u) ** 2.1
                cx = math.cos(ch["ang"]) * (ch["r0"] + ch["dist"] * ease_u)
                cy = math.sin(ch["ang"]) * (ch["r0"] + ch["dist"] * ease_u)
                cr = np.hypot(x - cx, y - cy)
                chip_m = np.clip(1.0 - (cr / ch["rad"]) ** 2, 0.0, 1.0) * ((1.0 - u) ** 1.2)
                alpha_map = np.maximum(alpha_map, chip_m * 0.92)
                rgb += chip_m[..., None] * np.array([0.42, 0.36, 0.30], dtype=np.float32) * 0.85

        alpha = np.clip(alpha_map, 0.0, 1.0)
        safe_a = np.maximum(alpha[..., None], 1e-4)
        straight = np.clip(rgb / safe_a, 0.0, 1.0)
        straight = np.where(alpha[..., None] > 0.004, straight, 0.0)
        out = np.zeros((h, w, 4), dtype=np.uint8)
        out[..., :3] = np.round(straight * 255.0).astype(np.uint8)
        out[..., 3] = np.round(alpha * 255.0).astype(np.uint8)
        frames.append(out)

    frames[-1][:] = 0
    return frames


# ---------------------------------------------------------------------------
# 15. WHIRLWIND ARC (512x512, 24 frames) — full 300 deg spinning cyclone blade
# ---------------------------------------------------------------------------
def gen_whirlwind_arc() -> list[np.ndarray]:
    w = h = 512
    n_frames = 24
    x, y = make_grid(w, h)
    r = np.hypot(x, y)
    theta = np.arctan2(y, x)  # [-pi, pi]
    wisp = angular_noise(theta, seed=616, freqs=(6, 14, 24, 38))

    rng = np.random.default_rng(616)
    sparks = []
    for _ in range(36):
        ang = float(rng.uniform(-math.pi, math.pi))
        sparks.append({
            "ox": math.cos(ang) * 0.54,
            "oy": math.sin(ang) * 0.54,
            "r0": 0.0,
            "dist": float(rng.uniform(0.20, 0.44)),
            "ang": ang + 0.85 + float(rng.uniform(-0.25, 0.25)),
            "curve": -0.45,
            "t0": float(rng.uniform(0.05, 0.35)),
            "life": float(rng.uniform(0.38, 0.72)),
            "color": (1.55, 1.42, 1.05),
            "thick": float(rng.uniform(1.5, 2.7)),
            "intensity": float(rng.uniform(1.1, 1.8)),
        })

    frames: list[np.ndarray] = []
    for i in range(n_frames):
        t = i / (n_frames - 1)
        hdr = np.zeros((h, w, 3), dtype=np.float32)

        if t < 0.94:
            # Wrap-around sweep across 5.3 rad (~305 deg)
            head_ang = -2.8 + 5.5 * min(1.0, (t / 0.46) ** 0.75)
            tail_ang = -2.8 + 5.1 * max(0.0, (t - 0.14) / 0.76) ** 1.35
            rel = (theta - tail_ang) % (2.0 * math.pi)
            span = max(0.05, head_ang - tail_ang)
            in_arc = rel <= min(span, 5.4)
            u_arc = np.clip(rel / max(span, 1e-4), 0.0, 1.0)
            profile = np.where(in_arc, np.maximum(0.0, np.sin(u_arc * math.pi)) ** 0.55, 0.0)
            lead = np.where(in_arc, u_arc ** 1.7, 0.0)

            base_r = 0.56 + 0.12 * t + 0.02 * wisp * t
            half_thick = (0.088 * (1.0 - 0.55 * t)) * (0.32 + 0.88 * profile)
            rd = np.abs(r - base_r) / np.maximum(half_thick, 1e-4)
            core = np.exp(-(rd ** 2) * 3.0) * profile
            aura = np.exp(-(rd ** 2) * 0.76) * profile

            inner_r = base_r - 0.13
            rd2 = np.abs(r - inner_r) / np.maximum(half_thick * 0.55, 1e-4)
            inner = np.exp(-(rd2 ** 2) * 3.0) * profile * max(0.0, 1.0 - t * 1.2)

            dissolve = max(0.0, 1.0 - max(0.0, (t - 0.48) / 0.46) ** 1.45)
            hdr += (
                aura[..., None] * np.array([0.65, 0.88, 1.20], dtype=np.float32) * 0.88
                + core[..., None] * np.array([1.60, 1.62, 1.70], dtype=np.float32) * (1.15 + 0.55 * lead[..., None])
                + inner[..., None] * np.array([0.90, 1.05, 1.30], dtype=np.float32) * 0.65
            ) * dissolve

        draw_sparks(hdr, sparks, t, w, h)
        hdr = add_bloom(hdr, sigma1=4.5, sigma2=14.0, w1=0.46, w2=0.26)
        frames.append(hdr_to_straight_rgba(hdr))

    frames[-1][:] = 0
    return frames


# ---------------------------------------------------------------------------
# 16. THROWN SPIN (256x256, 16 frames) — spinning steel blur for thrown weapons
# ---------------------------------------------------------------------------
def gen_thrown_spin() -> list[np.ndarray]:
    w = h = 256
    n_frames = 16
    x, y = make_grid(w, h)
    r = np.hypot(x, y)
    theta = np.arctan2(y, x)

    frames: list[np.ndarray] = []
    for i in range(n_frames):
        t = i / (n_frames - 1)
        hdr = np.zeros((h, w, 3), dtype=np.float32)
        rot = t * math.pi * 4.0  # Two crisp revolutions per loop

        # Spinning blade silhouette + circular motion-blur rim
        u = x * math.cos(rot) + y * math.sin(rot)
        v = -x * math.sin(rot) + y * math.cos(rot)
        blade = np.exp(-((u / 0.52) ** 2)) * np.exp(-((v / 0.085) ** 2)) * (r <= 0.58)
        cross = np.exp(-((v / 0.34) ** 2)) * np.exp(-((u / 0.065) ** 2)) * (r <= 0.42)
        rim = np.exp(-(((r - 0.44) / 0.08) ** 2) * 2.2) * (0.45 + 0.55 * np.abs(np.sin(theta * 2.0 - rot)))

        env = 0.85 + 0.15 * math.sin(t * math.pi)
        hdr += (
            rim[..., None] * np.array([0.75, 0.92, 1.18], dtype=np.float32) * 0.85
            + (blade + cross * 0.8)[..., None] * np.array([1.45, 1.50, 1.60], dtype=np.float32)
        ) * env

        hdr = add_bloom(hdr, sigma1=3.2, sigma2=10.0, w1=0.45, w2=0.25)
        frames.append(hdr_to_straight_rgba(hdr))

    frames[-1][:] = 0
    return frames


# ---------------------------------------------------------------------------
# 17. SIPHON BEAM (384x160, 20 frames) — flowing energy stream for life drain (+X)
# ---------------------------------------------------------------------------
def gen_siphon_beam() -> list[np.ndarray]:
    w, h = 384, 160
    n_frames = 20
    x, y = make_grid(w, h)  # x in [-2.4, 2.4]
    u = (x + 2.4) / 4.8     # [0, 1] left-to-right

    frames: list[np.ndarray] = []
    for i in range(n_frames):
        t = i / (n_frames - 1)
        hdr = np.zeros((h, w, 3), dtype=np.float32)

        if t < 0.95:
            env = math.sin(min(1.0, t / 0.94) * math.pi) ** 0.75
            taper = np.maximum(0.0, np.sin(np.clip(u, 0.0, 1.0) * math.pi)) ** 0.55

            # Two intertwined flowing arcane strands + bright pulses sliding +X
            wave1 = 0.24 * np.sin(u * 10.0 - t * 14.0) * taper
            wave2 = -0.22 * np.sin(u * 8.5 - t * 12.0 + 1.4) * taper
            s1 = np.exp(-(((y - wave1) / 0.095) ** 2) * 2.2) * taper
            s2 = np.exp(-(((y - wave2) / 0.12) ** 2) * 1.9) * taper

            pulses = np.zeros_like(u)
            for k in range(5):
                px = ((k / 5.0) + t * 1.6) % 1.0
                py = 0.16 * math.sin(px * 9.0 - t * 11.0 + k)
                d = np.hypot((u - px) * 2.6, y - py)
                pulses += np.exp(-d * 10.5) * taper

            lum = (s1 * 1.25 + s2 * 0.9 + pulses * 1.35) * env
            hdr += lum[..., None] * np.array([1.15, 1.25, 1.35], dtype=np.float32)

        hdr = add_bloom(hdr, sigma1=3.8, sigma2=11.0, w1=0.48, w2=0.28)
        frames.append(hdr_to_straight_rgba(hdr))

    frames[-1][:] = 0
    return frames


# ---------------------------------------------------------------------------
# 18. SHELL EJECT (256x256, 20 frames) — tumbling brass casing + wisp of smoke (+Y/right)
# ---------------------------------------------------------------------------
def gen_shell_eject() -> list[np.ndarray]:
    w = h = 256
    n_frames = 20
    x, y = make_grid(w, h)

    frames: list[np.ndarray] = []
    for i in range(n_frames):
        t = i / (n_frames - 1)
        hdr = np.zeros((h, w, 3), dtype=np.float32)

        if t < 0.94:
            # Parabolic arc starting near (-0.45, 0.15) arcing up and right, tumbling cleanly
            ease = 1.0 - (1.0 - t) ** 1.4
            cx = -0.45 + 1.15 * ease
            cy = 0.12 - 0.62 * math.sin(min(1.0, t * 1.15) * math.pi) + 0.55 * (t ** 1.8)
            spin = t * math.pi * 5.2
            u = (x - cx) * math.cos(spin) + (y - cy) * math.sin(spin)
            v = -(x - cx) * math.sin(spin) + (y - cy) * math.cos(spin)

            # Rectangular brass shell casing
            casing = np.exp(-np.maximum(0.0, np.abs(u) - 0.085) * 48.0) * np.exp(-np.maximum(0.0, np.abs(v) - 0.030) * 58.0)
            glint = np.exp(-np.hypot(x - cx, y - cy) * 14.0) * max(0.0, math.sin(t * math.pi * 6.0)) * 0.7
            env = min(1.0, t / 0.08) * ((1.0 - max(0.0, (t - 0.65) / 0.29)) ** 1.4)

            hdr += casing[..., None] * np.array([1.45, 1.08, 0.42], dtype=np.float32) * (1.25 * env)
            hdr += glint[..., None] * np.array([1.6, 1.45, 1.05], dtype=np.float32) * env

            # Trailing wispy smoke puffs along earlier positions of the arc
            for s in range(5):
                st = max(0.0, t - 0.05 * (s + 1))
                se = 1.0 - (1.0 - st) ** 1.4
                sx = -0.45 + 1.15 * se
                sy = 0.12 - 0.62 * math.sin(min(1.0, st * 1.15) * math.pi) + 0.55 * (st ** 1.8) - 0.05 * s
                sr = np.hypot(x - sx, y - sy)
                rad = 0.055 + 0.03 * s
                puff = np.exp(-((sr / rad) ** 2) * 1.8) * max(0.0, 1.0 - t * 1.05) * 0.28
                hdr += puff[..., None] * np.array([0.85, 0.88, 0.92], dtype=np.float32)

        hdr = add_bloom(hdr, sigma1=2.4, sigma2=7.0, w1=0.35, w2=0.16)
        frames.append(hdr_to_straight_rgba(hdr))

    frames[-1][:] = 0
    return frames


def save_preview_sheet(all_clips: dict[str, list[np.ndarray]], preview_path: Path) -> None:
    """Render a checkerboard contact sheet of peak frames for visual verification."""
    rows = []
    tile_h = 160
    tile_w = 240
    sample_fracs = (0.08, 0.22, 0.42, 0.68)

    for name, frames in all_clips.items():
        row_tiles = []
        for frac in sample_fracs:
            idx = min(len(frames) - 1, max(0, int(round(frac * (len(frames) - 1)))))
            fr = cv2.resize(frames[idx], (tile_w, tile_h), interpolation=cv2.INTER_AREA)
            # Dark checkerboard background so alpha & fringes are easy to inspect
            yy, xx = np.mgrid[0:tile_h, 0:tile_w]
            checker = np.where(((xx // 16) + (yy // 16)) % 2 == 0, 28, 42).astype(np.float32)
            bg = np.stack([checker, checker * 0.95, checker * 1.08], axis=-1)
            a = fr[..., 3:4].astype(np.float32) / 255.0
            comp = np.clip(fr[..., :3].astype(np.float32) * a + bg * (1.0 - a), 0, 255).astype(np.uint8)
            cv2.putText(comp, f"{name} f{idx}", (8, 20), cv2.FONT_HERSHEY_SIMPLEX, 0.45, (220, 220, 230), 1, cv2.LINE_AA)
            row_tiles.append(comp)
        rows.append(np.concatenate(row_tiles, axis=1))

    sheet = np.concatenate(rows, axis=0)
    preview_path.parent.mkdir(parents=True, exist_ok=True)
    cv2.imwrite(str(preview_path), cv2.cvtColor(sheet, cv2.COLOR_RGB2BGR))


def main() -> int:
    generators = {
        "slash-arc": gen_slash_arc,
        "slash-arc-2": gen_slash_arc_2,
        "pierce-thrust": gen_pierce_thrust,
        "bludgeon-impact": gen_bludgeon_impact,
        "shield-block": gen_shield_block,
        "parry-clash": gen_parry_clash,
        "ground-dust": gen_ground_dust,
        "whirlwind-arc": gen_whirlwind_arc,
        "thrown-spin": gen_thrown_spin,
        "siphon-beam": gen_siphon_beam,
        "crit-burst": gen_crit_burst,
        "projectile-arrow": gen_projectile_arrow,
        "projectile-spell": gen_projectile_spell,
        "spell-impact": gen_spell_impact,
        "muzzle-flash": gen_muzzle_flash,
        "bullet-tracer": gen_bullet_tracer,
        "misfire-puff": gen_misfire_puff,
        "gun-smoke": gen_gun_smoke,
        "shell-eject": gen_shell_eject,
        "blood-spray": lambda: gen_blood_spray(seed=1004, cone_span=0.54, skew=0.0, drop_count=52, mist_weight=0.92),
        "blood-spray-2": lambda: gen_blood_spray(seed=2027, cone_span=0.38, skew=-0.16, drop_count=40, mist_weight=0.72, min_rad=0.028, max_rad=0.078),
        "blood-spray-3": lambda: gen_blood_spray(seed=3091, cone_span=0.72, skew=0.10, drop_count=68, mist_weight=1.05, min_rad=0.016, max_rad=0.052),
        "gun-impact": gen_gun_impact,
    }

    args = sys.argv[1:]
    only_names: set[str] = set()
    preview_arg: str | None = None
    i = 0
    while i < len(args):
        if args[i] == "--only" and i + 1 < len(args):
            only_names.update(args[i + 1].split(","))
            i += 2
        else:
            preview_arg = args[i]
            i += 1

    rendered: dict[str, list[np.ndarray]] = {}
    for name, fn in generators.items():
        if only_names and name not in only_names:
            continue
        frames = fn()
        out_file = OUT_DIR / f"{name}.webm"
        encode_webm_alpha(frames, out_file, fps=FPS)
        size_kb = out_file.stat().st_size / 1024.0
        print(f"OK  {out_file.relative_to(ROOT)}  ({len(frames)} frames, {size_kb:.1f} KB)")
        rendered[name] = frames

    if preview_arg:
        preview = Path(preview_arg)
        save_preview_sheet(rendered, preview)
        print(f"Preview saved: {preview}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
