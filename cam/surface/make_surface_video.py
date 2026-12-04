"""데이터셋 5 기반 '가동 중 레일 측면' 학습용 영상 만들기 (표면 결함 CV용)

실제 설비 카메라 영상이 없어서, 데이터셋 5의 코일 순서와 모델 판정을 따라
강판이 S5 스탠드를 지나 흘러가는 영상을 만든다. 모델이 점검(inspect)으로 판정한 코일은
스탠드를 지난 뒤 표면에 결함이 보이고, 넣은 결함의 위치·종류는 labels.csv에 그대로 기록된다.
→ 사람이 라벨링하지 않아도 CV 모델을 학습·평가할 수 있다. 성능은 항상 '생성 영상 기준'.

데이터 원칙
  - 결함 여부는 모델 판정(demo/db_export, 라벨 없음)만 쓴다. 정답 라벨 열은 읽지 않는다.
  - 데이터셋 5 원본에서는 코일 조건 열(속도·폭·롤 지름)만 읽는다.
  - 100코일 구간 중 불량 코일 비율이 max-rate(기본 10%) 이하인 구간만 고른다.
  - 구간은 코일 번호로 학습 / 검증 / 시험을 나눈다 (서로 겹치지 않음, 시드도 다름).

분야 → 화면에 보이는 결함 (스탠드를 지난 판 윗면에만 나타남)
  workroll   → roll_mark   롤 둘레 간격으로 반복되는 눌린 자국
  bearing    → chatter     판을 가로지르는 줄무늬 (진동)
  electrical → slip_scratch 길게 긁힌 밝은 선 (속도 흔들림)
  reduction  → edge_wave   판 가장자리 물결 무늬
  (판정 없음) → scale, pit  센서로는 안 잡히는 결함. 정상 코일에 낮은 확률로 무작위

사용 (저장소 폴더에서, ffmpeg 필요)
  python cam/surface/make_surface_video.py --list              # 후보 구간만 보기
  python cam/surface/make_surface_video.py                     # 자동 선정 5구간 생성
  python cam/surface/make_surface_video.py --windows 4700:train 13400:val --seconds 30   # 짧게 시험

결과 (out/surface/, git에 올리지 않음)
  <split>_<시작코일>.mp4   영상 (960×540, 15fps, H.264)
  <split>_<시작코일>_labels.csv   프레임마다 보이는 결함 상자 (x, y, w, h)
  <split>_<시작코일>_coils.csv    코일별 판정·결함·통과 시각
  windows.json            고른 구간 요약
"""
import argparse
import csv
import json
import math
import shutil
import subprocess
from collections import defaultdict
from pathlib import Path

import cv2
import numpy as np

W, H, FPS = 960, 540, 15
STAND_X = 250                 # S5 스탠드 중심 x
EXIT_X = STAND_X + 60         # 여기부터 오른쪽이 '스탠드를 지난 판' (결함이 보이는 구역)
CAPTURE_X = 640               # 출측 카메라가 코일을 찍는 위치 (코일 가운데가 여기를 지날 때)
BAND_C = 330                  # 판 윗면 띠의 중심 y
BAND_MAX = 84                 # 판 윗면 최대 높이(px). 코일 폭에 따라 64~81px
COIL_LEN = 300                # 코일 1개의 화면 길이(px)
WR_R, BUR_R = 22, 44          # 작업롤·보강롤 반지름(px)
PAD_COILS = 4                 # 화면을 채우려고 구간 앞뒤에 붙이는 코일 수 (라벨에는 in_window=0)

DOMAINS = ("workroll", "bearing", "electrical", "reduction")
DEFECT_OF = {"workroll": "roll_mark", "bearing": "chatter",
             "electrical": "slip_scratch", "reduction": "edge_wave"}
SPLIT_RANGE = {"train": (2000, 13000), "val": (13000, 16000), "test": (16000, 20005)}
SPLIT_COUNT = {"train": 3, "val": 1, "test": 1}
SPLIT_SEED = {"train": 101, "val": 202, "test": 303}


# ── 데이터 읽기 ────────────────────────────────────────────────────────────
def load_judgments(export_dir: Path):
    """분야별 점검 판정: {row_num: {domain: 최대 확률}}, 임계값"""
    rules = {r["rule_version"]: r for r in json.loads((export_dir / "rules.json").read_text(encoding="utf-8"))}
    flags = defaultdict(dict)
    thresholds = {}
    for f in sorted(export_dir.glob("judgment_*_d5.csv")):
        rest = f.stem[len("judgment_"):-len("_d5")]
        domain, rule = rest.split("_", 1)
        thresholds[domain] = float(rules[rule]["params"].get("threshold", 0.5))
        with f.open(newline="", encoding="utf-8") as fh:
            for r in csv.DictReader(fh):
                if r["decision"] == "inspect":
                    row = int(r["row_num"])
                    p = float(r["prob"] or 0)
                    flags[row][domain] = max(p, flags[row].get(domain, 0.0))
    return flags, thresholds


def load_conditions(csv_path: Path):
    """데이터셋 5에서 코일 조건 열만 읽는다 (행 순서 = row_num)"""
    keep = ("width", "thickness_exit", "roll_speed_5", "work_roll_diam_5")
    out = []
    with csv_path.open(newline="", encoding="utf-8") as fh:
        for r in csv.DictReader(fh):
            out.append({k: float(r[k]) for k in keep})
    return out


# ── 구간 고르기 ────────────────────────────────────────────────────────────
def candidates(flags, size, max_rate, min_rate):
    rows = []
    for start in range(2000, 20005 - size + 1, size):
        bad = [r for r in range(start, start + size) if r in flags]
        rate = len(bad) / size
        if min_rate <= rate <= max_rate:
            doms = defaultdict(int)
            for r in bad:
                for d in flags[r]:
                    doms[d] += 1
            rows.append({"start": start, "bad": len(bad), "rate": rate, "domains": dict(doms)})
    return rows


def pick_windows(cands):
    """분할마다 구간 조합을 다 비교해, 분야별 불량 코일 수의 '최솟값'이 가장 큰 조합을 고른다
    (어느 분야도 너무 적지 않게). 구간끼리는 1,000코일 이상 떨어지게 한다"""
    from itertools import combinations
    chosen = []
    for split, (lo, hi) in SPLIT_RANGE.items():
        pool = [c for c in cands if lo <= c["start"] and c["start"] + 100 <= hi]
        best, best_key = None, None
        for combo in combinations(pool, SPLIT_COUNT[split]):
            starts = sorted(c["start"] for c in combo)
            if any(b - a < 1000 for a, b in zip(starts, starts[1:])):
                continue
            per = {d: sum(c["domains"].get(d, 0) for c in combo) for d in DOMAINS}
            key = (sum(v > 0 for v in per.values()), min(per.values()), sum(c["bad"] for c in combo), -starts[0])
            if best_key is None or key > best_key:
                best, best_key = combo, key
        chosen += sorted((dict(c, split=split) for c in best or ()), key=lambda c: c["start"])
    return chosen


# ── 그리기 재료 ────────────────────────────────────────────────────────────
def make_background(rng):
    y = np.linspace(0, 1, H, dtype=np.float32)[:, None]
    base = (66 + 42 * y) * np.ones((H, W), np.float32)
    texture = cv2.GaussianBlur(rng.normal(0, 9, (H, W)).astype(np.float32), (0, 0), 3)
    img = cv2.cvtColor(np.clip(base + texture, 0, 255).astype(np.uint8), cv2.COLOR_GRAY2BGR)
    img[:, :, 0] = np.clip(img[:, :, 0].astype(int) + 12, 0, 255)
    cv2.rectangle(img, (0, 505), (W, H), (50, 54, 58), -1)                      # 바닥
    # 판 아래 롤러 테이블
    cv2.rectangle(img, (0, BAND_C + BAND_MAX // 2 + 8), (W, BAND_C + BAND_MAX // 2 + 18), (58, 62, 68), -1)
    for x in range(10, W, 46):
        cv2.circle(img, (x, BAND_C + BAND_MAX // 2 + 13), 7, (90, 96, 102), -1, cv2.LINE_AA)
    # 스탠드 하우징
    for x in (STAND_X - 95, STAND_X + 60):
        cv2.rectangle(img, (x, 120), (x + 35, 505), (86, 94, 102), -1)
        cv2.rectangle(img, (x, 120), (x + 35, 505), (40, 44, 48), 2)
    cv2.rectangle(img, (STAND_X - 105, 104), (STAND_X + 105, 132), (96, 104, 112), -1)
    cv2.putText(img, "S5", (STAND_X - 14, 124), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (230, 230, 230), 2)
    for x in range(0, W, 40):                                                    # 안전 표시선
        cv2.line(img, (x, 512), (x + 20, 512), (40, 170, 220), 3)
    return img


def draw_roll(img, cx, cy, r, angle):
    cv2.circle(img, (cx, cy), r, (150, 156, 162), -1, cv2.LINE_AA)
    cv2.circle(img, (cx, cy), r, (60, 64, 68), 2, cv2.LINE_AA)
    for k in range(6):
        a = angle + k * math.pi / 3
        p1 = (cx + int(r * 0.35 * math.cos(a)), cy + int(r * 0.35 * math.sin(a)))
        p2 = (cx + int(r * 0.9 * math.cos(a)), cy + int(r * 0.9 * math.sin(a)))
        cv2.line(img, p1, p2, (70, 74, 80), max(2, r // 12), cv2.LINE_AA)
    cv2.circle(img, (cx, cy), max(4, r // 5), (45, 48, 52), -1, cv2.LINE_AA)


def intensity(p, th):
    """대시보드 3D 화면과 같은 강도: 0.65 + 0.35 × (확률 − 임계값) ÷ (1 − 임계값)"""
    return float(np.clip(0.65 + 0.35 * (p - th) / max(1e-6, 1 - th), 0.65, 1.0))


# ── 판 텍스처와 결함 ─────────────────────────────────────────────────────────
# ── CR7-DET 실제 결함 사진 ─────────────────────────────────────────────────
# CR7-DET (Zenodo 10.5281/zenodo.14263276, CC BY 4.0): 중국 철강사 냉간압연 강판 표면 결함 4,140장, YOLO 라벨
CR7_NAMES = ["inclusion", "dents", "oil_spot", "pits", "punching", "linear", "macular"]
ROLL_CLASSES = ("dents", "linear")        # 작업롤 원인으로 설명 가능한 결함 (롤 눌림 자국, 롤러 긁힘)
OTHER_CLASSES = ("inclusion", "oil_spot", "pits", "punching", "macular")
CR7_SPLIT_CUT = (70, 85)                  # 이미지 이름 해시로 학습 70% / 검증 15% / 시험 15%


def cr7_split(stem: str) -> str:
    import hashlib
    v = int(hashlib.md5(stem.encode()).hexdigest(), 16) % 100
    return "train" if v < CR7_SPLIT_CUT[0] else "val" if v < CR7_SPLIT_CUT[1] else "test"


def load_cr7(root: Path):
    """CR7-DET 결함 조각 은행: {분할: {클래스: [조각]}}

    - 원본은 압연 방향이 세로라서 90° 돌려 영상의 흐름(가로)에 맞춘다
    - 조각은 '주변 밝기와의 차이'로 저장해 우리 판 위에 더한다 (밝기·색이 달라도 결함 모양만 옮겨짐)
    - 판 바깥(검은 배경)이 많이 섞인 조각은 버린다
    """
    img_dir, lab_dir = root / "image", root / "label"
    bank = {sp: defaultdict(list) for sp in SPLIT_RANGE}
    listing = []
    for lab in sorted(lab_dir.glob("*.txt")):
        img_path = img_dir / (lab.stem + ".jpg")
        if not img_path.exists():
            continue
        sp = cr7_split(lab.stem)
        listing.append((img_path.name, sp))
        g = cv2.imread(str(img_path), cv2.IMREAD_GRAYSCALE)
        if g is None:
            continue
        H0, W0 = g.shape
        for line in lab.read_text().split("\n"):
            parts = line.split()
            if len(parts) != 5:
                continue
            cls = CR7_NAMES[int(parts[0])]
            xc, yc, w, h = (float(v) for v in parts[1:])
            x0, x1 = int((xc - w / 2) * W0) - 3, int((xc + w / 2) * W0) + 3
            y0, y1 = int((yc - h / 2) * H0) - 3, int((yc + h / 2) * H0) + 3
            x0, y0, x1, y1 = max(0, x0), max(0, y0), min(W0, x1), min(H0, y1)
            crop = g[y0:y1, x0:x1].astype(np.float32)
            if crop.shape[0] < 6 or crop.shape[1] < 6 or (crop < 30).mean() > 0.15:
                continue
            crop = cv2.rotate(crop, cv2.ROTATE_90_CLOCKWISE)
            delta = crop - float(np.median(crop))
            ph, pw = delta.shape
            ramp = lambda n: np.clip(np.minimum(np.arange(n), np.arange(n)[::-1]) / 3.0, 0, 1)
            delta *= np.outer(ramp(ph), ramp(pw)).astype(np.float32)     # 가장자리를 부드럽게
            bank[sp][cls].append({"delta": delta, "src": img_path.name, "cls": cls})
    return bank, listing


def paste_cr7(img, rng, row, d, a, m0, top, h, patch, positions, v_frac):
    """조각을 판 띠 높이에 맞게 줄여 positions(재료 좌표)마다 붙이고 상자를 돌려준다"""
    delta = patch["delta"]
    ph, pw = delta.shape
    s = min(0.7 * h / ph, 0.8 * COIL_LEN / pw, 1.6)
    s = max(s, 8.0 / max(ph, pw)) if max(ph, pw) * s < 8 else s
    tw, th = max(3, int(round(pw * s))), max(3, int(round(ph * s)))
    small = cv2.resize(delta, (tw, th), interpolation=cv2.INTER_AREA) * (1.3 * a)
    v0 = top + 2 + int(v_frac * max(1, h - th - 4))
    out = []
    for m in positions:
        m = int(m)
        if m < m0 or m + tw > m0 + COIL_LEN:
            continue
        img[v0:v0 + th, m:m + tw] += small
        out.append(_box(row, d, patch["cls"], a, m - 1, m + tw + 1, v0, v0 + th, patch["src"]))
    return out


def build_strip(rows, conds, flags, thresholds, rng, extra_rate, bank, fp_rate):
    """판 전체를 '재료 좌표' 텍스처로 미리 만든다. 열 m = 코일 머리부터 잰 길이(px)

    clean: 스탠드 전 (결함 없음) / defect: 스탠드 후 / mask: 판이 있는 칸
    defects: 결함 하나하나의 재료 좌표 상자
    """
    n = len(rows)
    L = n * COIL_LEN
    clean = np.zeros((BAND_MAX, L), np.float32)
    mask = np.zeros((BAND_MAX, L), bool)
    defects = []

    streak = cv2.GaussianBlur(rng.normal(0, 6, (BAND_MAX, 1)).astype(np.float32), (0, 0), 2)
    grain = cv2.GaussianBlur(rng.normal(0, 4, (BAND_MAX, L)).astype(np.float32), (0, 0), sigmaX=8, sigmaY=0.6)
    for k, row in enumerate(rows):
        c = conds[row]
        h = int(round(c["width"] / 16))                       # 폭 1047~1293mm → 65~81px
        top = (BAND_MAX - h) // 2
        m0, m1 = k * COIL_LEN, (k + 1) * COIL_LEN
        shade = 186 + (c["thickness_exit"] - 1.0) * 14        # 두께에 따라 아주 조금 다른 밝기
        clean[top:top + h, m0:m1] = shade + streak[top:top + h] + grain[top:top + h, m0:m1]
        clean[top:top + 3, m0:m1] += 22                       # 위쪽 모서리 반사
        clean[top + h - 3:top + h, m0:m1] -= 40               # 아래쪽 모서리 그림자
        mask[top:top + h, m0:m1] = True
        clean[top:top + h, m0:m0 + 3] = 95                    # 코일 이음매(용접선)
    delta = np.zeros_like(clean)                              # 결함은 밝기 변화량으로 그린다
    camera_visible = {}                                       # 작업롤 점검 코일이 카메라에 보이는지 (정답)
    prev = None                                               # 같은 롤이면 같은 자국: 직전 작업롤 코일의 조각

    for k, row in enumerate(rows):
        c = conds[row]
        h = int(round(c["width"] / 16))
        top = (BAND_MAX - h) // 2
        m0 = k * COIL_LEN
        doms = flags.get(row, {})
        for d, p in doms.items():
            a = intensity(p, thresholds.get(d, 0.5))
            if d == "workroll" and bank:
                # 센서 오경보 흉내: 일부 점검 코일은 판에 아무 흔적이 없다 (비율 = 1 − 정밀도)
                if rng.random() < fp_rate:
                    camera_visible[row] = False
                    prev = None
                    continue
                camera_visible[row] = True
                if prev is None or prev["row"] != row - 1:
                    cls = ROLL_CLASSES[int(rng.integers(len(ROLL_CLASSES)))]
                    pool = bank[cls]
                    prev = {"patch": pool[int(rng.integers(len(pool)))],
                            "v": float(rng.random()), "phase": int(rng.integers(5, 60))}
                prev["row"] = row
                period = int(round(math.pi * c["work_roll_diam_5"] / 14))   # 롤 둘레마다 같은 자국
                positions = range(m0 + prev["phase"], m0 + COIL_LEN, period)
                defects += paste_cr7(delta, rng, row, d, a, m0, top, h, prev["patch"], positions, prev["v"])
            else:
                defects += DRAW[d](delta, rng, row, d, a, m0, top, h, c)
        if not doms:                                          # 센서와 무관한 표면 결함
            if bank:
                if rng.random() < extra_rate * 2:
                    cls = OTHER_CLASSES[int(rng.integers(len(OTHER_CLASSES)))]
                    pool = bank[cls]
                    patch = pool[int(rng.integers(len(pool)))]
                    pos = [m0 + int(rng.integers(10, COIL_LEN - 60))]
                    defects += paste_cr7(delta, rng, row, None, 0.8, m0, top, h, patch, pos, float(rng.random()))
            else:
                for kind in ("scale", "pit"):
                    if rng.random() < extra_rate:
                        defects += DRAW[kind](delta, rng, row, None, 0.8, m0, top, h, c)
    defect = clean + delta * mask
    return np.clip(clean, 0, 255), np.clip(defect, 0, 255), mask, defects, camera_visible


def _box(row, domain, kind, a, m0, m1, v0, v1, src=""):
    return {"row_num": row, "domain": domain or "", "defect": kind, "intensity": round(a, 3),
            "m0": int(m0), "m1": int(m1), "v0": int(v0), "v1": int(v1), "src": src}


def d_roll_mark(img, rng, row, d, a, m0, top, h, c):
    """작업롤 손상 자국: 롤 둘레(π×지름)마다 같은 자리에 반복"""
    period = int(round(math.pi * c["work_roll_diam_5"] / 14))      # 570~594mm → 128~133px
    v = top + int(rng.integers(12, h - 14))
    start = m0 + int(rng.integers(8, 40))
    out = []
    for m in range(start, m0 + COIL_LEN - 14, period):
        cv2.ellipse(img, (m + 9, v), (9, 6), 0, 0, 360, -80 * a, -1, cv2.LINE_AA)
        cv2.ellipse(img, (m + 8, v - 3), (6, 2), 0, 180, 360, 40 * a, 1, cv2.LINE_AA)
        out.append(_box(row, d, "roll_mark", a, m - 1, m + 20, v - 8, v + 8))
    return out


def d_chatter(img, rng, row, d, a, m0, top, h, c):
    """베어링 진동: 판을 가로지르는 일정 간격 줄무늬"""
    s = m0 + int(rng.integers(20, 90))
    e = s + int(rng.integers(120, 180))
    for m in range(s, e, 9):
        img[top + 3:top + h - 3, m:m + 3] -= 34 * a
    return [_box(row, d, "chatter", a, s, e, top + 3, top + h - 3)]


def d_slip(img, rng, row, d, a, m0, top, h, c):
    """전기(속도 흔들림): 길게 긁힌 밝은 선 1~2개"""
    out = []
    for _ in range(int(rng.integers(1, 3))):
        v = top + int(rng.integers(8, h - 8))
        s = m0 + int(rng.integers(10, 120))
        e = s + int(rng.integers(110, 170))
        cv2.line(img, (s, v), (e, v + int(rng.integers(-3, 4))), 55 * a, 2, cv2.LINE_AA)
        cv2.line(img, (s, v + 2), (e, v + 2), -30 * a, 1, cv2.LINE_AA)
        out.append(_box(row, d, "slip_scratch", a, s - 2, e + 2, v - 5, v + 6))
    return out


def d_edge_wave(img, rng, row, d, a, m0, top, h, c):
    """압하 이상: 판 가장자리가 물결치는 무늬 (위·아래 가장자리 띠)"""
    s, e = m0 + 6, m0 + COIL_LEN - 6
    m = np.arange(s, e)
    wave = (np.sin((m - s) / 16.0 * 2 * math.pi) * 40 * a).astype(np.float32)
    band = max(10, h // 5)
    img[top:top + band, s:e] += wave
    img[top + h - band:top + h, s:e] += wave
    return [_box(row, d, "edge_wave", a, s, e, top, top + band),
            _box(row, d, "edge_wave", a, s, e, top + h - band, top + h)]


def d_scale(img, rng, row, d, a, m0, top, h, c):
    """스케일 눌림: 불규칙한 어두운 얼룩"""
    cx = m0 + int(rng.integers(40, COIL_LEN - 40))
    cy = top + int(rng.integers(14, h - 14))
    blob = np.zeros((28, 40), np.float32)
    for _ in range(6):
        cv2.circle(blob, (int(rng.integers(8, 32)), int(rng.integers(8, 20))), int(rng.integers(3, 7)), 1.0, -1)
    blob = cv2.GaussianBlur(blob, (0, 0), 1.5)
    img[cy - 14:cy + 14, cx - 20:cx + 20] -= blob * 60 * a
    return [_box(row, d, "scale", a, cx - 20, cx + 20, cy - 14, cy + 14)]


def d_pit(img, rng, row, d, a, m0, top, h, c):
    """구멍·핏: 작은 점이 모여 있음"""
    cx = m0 + int(rng.integers(30, COIL_LEN - 30))
    cy = top + int(rng.integers(12, h - 12))
    for _ in range(int(rng.integers(4, 8))):
        cv2.circle(img, (cx + int(rng.integers(-9, 10)), cy + int(rng.integers(-6, 7))), 2, -70 * a, -1, cv2.LINE_AA)
    return [_box(row, d, "pit", a, cx - 12, cx + 12, cy - 9, cy + 9)]


DRAW = {"workroll": d_roll_mark, "bearing": d_chatter, "electrical": d_slip,
        "reduction": d_edge_wave, "scale": d_scale, "pit": d_pit}


# ── 영상 한 편 만들기 ────────────────────────────────────────────────────────
def render(win, conds, flags, thresholds, out_dir: Path, max_seconds, extra_rate, bank=None, fp_rate=0.0):
    split, start = win["split"], win["start"]
    rng = np.random.default_rng(SPLIT_SEED[split] * 100000 + start)
    rows = list(range(start - PAD_COILS, start + 100 + PAD_COILS))
    window_rows = set(range(start, start + 100))
    clean, defect, mask, defects, camera_visible = build_strip(
        rows, conds, flags, thresholds, rng, extra_rate, bank[split] if bank else None, fp_rate)
    # 카메라 촬영: 작업롤 점검 코일의 가운데가 CAPTURE_X를 지날 때 판 부분만 잘라 저장
    targets = {k: r for k, r in enumerate(rows) if r in window_rows and "workroll" in flags.get(r, {})}
    shot_dir = out_dir / "captures" / f"{split}_{start:05d}"
    if targets:
        shot_dir.mkdir(parents=True, exist_ok=True)
    shots = []
    total = clean.shape[1]
    background = make_background(rng)
    noise_pool = [rng.normal(0, 1.6, (H, W, 1)).astype(np.float32) for _ in range(24)]

    name = f"{split}_{start:05d}"
    mp4 = out_dir / f"{name}.mp4"
    ff = subprocess.Popen([
        "ffmpeg", "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "bgr24",
        "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "24", "-pix_fmt", "yuv420p", str(mp4)],
        stdin=subprocess.PIPE)

    by0 = BAND_C - BAND_MAX // 2
    # 시작: 구간 첫 코일의 머리가 스탠드에 막 들어오는 순간 (오른쪽은 앞 코일들이 채움)
    # 재료 좌표 m(코일 머리부터 잰 길이)의 화면 x = pos - (m - head)
    head = PAD_COILS * COIL_LEN                     # 재료 좌표에서 구간 첫 코일의 머리
    pos = float(STAND_X)                            # 구간 첫 코일 머리의 화면 x
    end_m = (PAD_COILS + 100) * COIL_LEN            # 구간 마지막 코일 꼬리
    angle = 0.0

    labels_f = (out_dir / f"{name}_labels.csv").open("w", newline="", encoding="utf-8")
    lw = csv.writer(labels_f)
    lw.writerow(["frame", "time_s", "row_num", "in_window", "domain", "defect", "intensity", "x", "y", "w", "h", "source"])
    coil_times = defaultdict(dict)

    frame_i = 0
    max_frames = int(max_seconds * FPS) if max_seconds else None
    while True:
        # 화면 x ↔ 재료 m : x = pos - (m - head)  → m = head + pos - x
        tail_x = pos - (end_m - head)               # 구간 마지막 코일 꼬리의 화면 x
        if tail_x > W or (max_frames and frame_i >= max_frames):
            break
        m_at_stand = head + pos - STAND_X
        k_stand = int(m_at_stand // COIL_LEN)
        row_stand = rows[min(max(k_stand, 0), len(rows) - 1)]
        v = conds[row_stand]["roll_speed_5"] * 15.0  # 6.5~19.5 m/s → 약 97~293 px/s
        t = frame_i / FPS

        if row_stand in window_rows:
            ct = coil_times[row_stand]
            ct.setdefault("stand_in_s", round(t, 2))
            ct["stand_out_s"] = round(t, 2)

        frame = background.copy()
        # 판 띠: 화면 x마다 재료 열을 가져온다 (스탠드 전 = clean, 후 = defect)
        xs = np.arange(W)
        ms = np.floor(head + pos - xs).astype(int)
        ok = (ms >= 0) & (ms < total)
        band = np.zeros((BAND_MAX, W), np.float32)
        bmask = np.zeros((BAND_MAX, W), bool)
        src_clean, src_def = xs < EXIT_X, xs >= EXIT_X
        sel = ok & src_clean
        band[:, sel] = clean[:, ms[sel]]
        bmask[:, sel] = mask[:, ms[sel]]
        sel = ok & src_def
        band[:, sel] = defect[:, ms[sel]]
        bmask[:, sel] = mask[:, ms[sel]]
        region = frame[by0:by0 + BAND_MAX]
        b3 = np.repeat(band[:, :, None], 3, axis=2)
        b3[:, :, 0] += 6                            # 강판의 살짝 푸른 빛
        region[bmask] = np.clip(b3[bmask], 0, 255).astype(np.uint8)

        # 롤: 판 표면 속도에 맞춰 회전 (큰 롤은 천천히)
        angle += v / FPS / WR_R
        top_edge, bot_edge = BAND_C - BAND_MAX // 2 + 6, BAND_C + BAND_MAX // 2 - 6
        draw_roll(frame, STAND_X, top_edge - WR_R, WR_R, -angle)
        draw_roll(frame, STAND_X, bot_edge + WR_R, WR_R, angle)
        draw_roll(frame, STAND_X, top_edge - 2 * WR_R - BUR_R, BUR_R, angle * WR_R / BUR_R)
        draw_roll(frame, STAND_X, bot_edge + 2 * WR_R + BUR_R, BUR_R, -angle * WR_R / BUR_R)

        # HUD (판과 겹치지 않는 아래쪽)
        hud = f"CAM-S5 EXIT  COIL D5-{row_stand:05d}  {int(t // 60):02d}:{t % 60:05.2f}"
        cv2.rectangle(frame, (0, H - 26), (430, H), (20, 20, 20), -1)
        cv2.putText(frame, hud, (8, H - 8), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (220, 220, 220), 1, cv2.LINE_AA)
        cv2.putText(frame, "SYNTHETIC (D5 model judgments)", (W - 300, 22),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.5, (200, 200, 200), 1, cv2.LINE_AA)

        # 방해 요소: 센서 노이즈 + 조명 깜빡임 + 가끔 1px 흔들림
        light = 1.0 + 0.035 * math.sin(2 * math.pi * t / 7.0)
        f = frame.astype(np.float32) * light + noise_pool[frame_i % len(noise_pool)]
        frame = np.clip(f, 0, 255).astype(np.uint8)
        dx = int(rng.integers(-1, 2)) if rng.random() < 0.08 else 0
        if dx:
            frame = np.roll(frame, dx, axis=1)

        # 라벨: 스탠드를 지난 구역에 보이는 결함 상자
        visible = []
        for dbox in defects:
            x0 = pos - (dbox["m1"] - head) + dx
            x1 = pos - (dbox["m0"] - head) + dx
            x0, x1 = max(x0, EXIT_X), min(x1, W)
            if x1 - x0 >= 2:
                box = (int(x0), by0 + dbox["v0"], int(x1 - x0), dbox["v1"] - dbox["v0"])
                visible.append((dbox, box))
                lw.writerow([frame_i, round(t, 3), dbox["row_num"], int(dbox["row_num"] in window_rows),
                             dbox["domain"], dbox["defect"], dbox["intensity"], *box, dbox["src"]])

        # 촬영: 대상 코일의 가운데가 CAPTURE_X를 처음 넘은 프레임
        for k in [k for k in targets if k not in {s_["k"] for s_ in shots}]:
            cx = pos - (k * COIL_LEN + COIL_LEN / 2 - head)
            if cx >= CAPTURE_X:
                row = targets[k]
                cx0, cy0 = int(cx - COIL_LEN / 2 - 20), by0 - 8
                cx1, cy1 = min(W, int(cx + COIL_LEN / 2 + 20)), by0 + BAND_MAX + 8
                crop = frame[cy0:cy1, cx0:cx1]
                fname = f"{row:05d}.jpg"
                cv2.imwrite(str(shot_dir / fname), crop, [cv2.IMWRITE_JPEG_QUALITY, 92])
                boxes = [{"row_num": b["row_num"], "defect": b["defect"], "domain": b["domain"],
                          "x": bx - cx0, "y": by - cy0, "w": bw, "h": bh, "source": b["src"]}
                         for b, (bx, by, bw, bh) in visible
                         if bx + bw > cx0 and bx < cx1]
                shots.append({"k": k, "row_num": row, "frame": frame_i, "time_s": round(t, 2),
                              "image": f"captures/{split}_{start:05d}/{fname}",
                              "sensor_prob": round(flags[row]["workroll"], 4),
                              "camera_visible": int(camera_visible.get(row, True)),
                              "boxes": boxes})

        ff.stdin.write(frame.tobytes())
        pos += v / FPS
        frame_i += 1

    ff.stdin.close()
    ff.wait()
    labels_f.close()

    if shots:
        with (out_dir / f"{name}_captures.csv").open("w", newline="", encoding="utf-8") as fh:
            sw = csv.writer(fh)
            sw.writerow(["row_num", "frame", "time_s", "image", "sensor_prob", "camera_visible", "boxes_json"])
            for sh in shots:
                sw.writerow([sh["row_num"], sh["frame"], sh["time_s"], sh["image"], sh["sensor_prob"],
                             sh["camera_visible"], json.dumps(sh["boxes"], ensure_ascii=False)])

    # 코일 요약
    by_row = defaultdict(list)
    for dbox in defects:
        by_row[dbox["row_num"]].append(dbox["defect"])
    with (out_dir / f"{name}_coils.csv").open("w", newline="", encoding="utf-8") as fh:
        cw = csv.writer(fh)
        cw.writerow(["row_num", "split", "inspect_domains", "defects", "workroll_camera_visible",
                     "stand_in_s", "stand_out_s"])
        for row in range(start, start + 100):
            ct = coil_times.get(row, {})
            vis = camera_visible.get(row)
            cw.writerow([row, split, "|".join(sorted(flags.get(row, {}))),
                         "|".join(sorted(set(by_row.get(row, [])))), "" if vis is None else int(vis),
                         ct.get("stand_in_s", ""), ct.get("stand_out_s", "")])
    return {"video": mp4.name, "frames": frame_i, "seconds": round(frame_i / FPS, 1), "captures": len(shots),
            "camera_missing": sum(1 for sh in shots if not sh["camera_visible"])}


def main():
    ap = argparse.ArgumentParser(description="데이터셋 5 기반 표면 결함 학습용 영상 만들기")
    ap.add_argument("--data", default="data/tcm5_dataset_5.csv")
    ap.add_argument("--export", default="demo/db_export")
    ap.add_argument("--out", default="out/surface")
    ap.add_argument("--max-rate", type=float, default=0.10, help="100코일 중 불량 코일 비율 상한")
    ap.add_argument("--min-rate", type=float, default=0.04, help="너무 깨끗한 구간 제외 (학습할 불량이 있게)")
    ap.add_argument("--extra-rate", type=float, default=0.02, help="정상 코일에 scale·pit을 넣을 확률")
    ap.add_argument("--windows", nargs="*", help="직접 지정: 시작코일:분할 (예 4700:train 13400:val)")
    ap.add_argument("--seconds", type=float, default=0, help="영상 길이 제한(초). 0이면 100코일 전부")
    ap.add_argument("--list", action="store_true", help="후보 구간만 출력")
    ap.add_argument("--cr7", default="", help="CR7-DET 폴더 (image/, label/ 포함). 주면 실제 결함 사진을 합성")
    ap.add_argument("--fp-rate", type=float, default=None,
                    help="작업롤 점검 코일 중 카메라에 흔적이 없는 비율. 기본: 1 − metrics.json 작업롤 정밀도")
    args = ap.parse_args()

    if not shutil.which("ffmpeg"):
        raise SystemExit("ffmpeg가 필요합니다")
    flags, thresholds = load_judgments(Path(args.export))
    cands = candidates(flags, 100, args.max_rate, args.min_rate)

    if args.windows:
        by_start = {c["start"]: c for c in candidates(flags, 100, 1.0, 0.0)}
        wins = []
        for w in args.windows:
            s, split = w.split(":")
            wins.append(dict(by_start[int(s)], split=split))
    else:
        wins = pick_windows(cands)

    print(f"후보 {len(cands)}개 (불량 {args.min_rate:.0%}~{args.max_rate:.0%})")
    for w in wins:
        print(f"  {w['split']:<5} {w['start']:>5}~{w['start'] + 99:<5} 불량 {w['bad']:>2}/100  {w['domains']}")
    if args.list:
        return

    conds = load_conditions(Path(args.data))
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)

    bank, fp_rate = None, 0.0
    if args.cr7:
        bank, listing = load_cr7(Path(args.cr7))
        with (out_dir / "cr7_split.csv").open("w", newline="", encoding="utf-8") as fh:
            csv.writer(fh).writerows([("image", "split"), *listing])      # 모델 학습도 같은 분할을 쓴다
        for sp, by_cls in bank.items():
            print(f"  CR7 {sp:<5} " + ", ".join(f"{c} {len(v)}" for c, v in sorted(by_cls.items())))
        if args.fp_rate is None:
            metrics = json.loads((Path(args.export) / "metrics.json").read_text(encoding="utf-8"))
            fp_rate = round(1 - float(metrics["workroll"]["precision"]), 3)
        else:
            fp_rate = args.fp_rate
        print(f"  작업롤 점검 중 카메라 흔적 없음 비율: {fp_rate}")

    summary = []
    for w in wins:
        info = render(w, conds, flags, thresholds, out_dir, args.seconds, args.extra_rate, bank, fp_rate)
        print(f"  → {info['video']}  {info['seconds']}초 ({info['frames']}프레임)  "
              f"촬영 {info['captures']}장 (흔적 없음 {info['camera_missing']})")
        summary.append(dict(w, **info))
    (out_dir / "windows.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
