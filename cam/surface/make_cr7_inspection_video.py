"""CR7-DET 사진으로 '출측 표면검사 카메라' 시뮬레이션 영상 만들기

실제 설비 카메라 영상이 없어서, CR7-DET(냉연 강판 표면 결함 사진 4,140장 + YOLO 라벨)를
이어 붙여 S5 스탠드를 지난 강판이 카메라 아래로 흘러가는 영상을 만든다.

  - 결함 없는 구간: 결함 상자를 지운(inpaint) 사진을 이어 붙인다
  - 결함 구간: 원본 사진을 그대로 쓴다. 결함이 화면의 '검사선'을 지나는 순간 라벨 상자와 종류를 표시한다
  - 사진 사이 경계는 밝기를 맞추고 겹쳐서 부드럽게 잇는다 → 하나의 긴 강판처럼 보인다
  - 강판 길이 = 속도 × 영상 길이로 맞춰 끝과 처음이 이어진다 → 반복 재생해도 끊김이 없다

색 상자는 CR7-DET 라벨(정답)을 그대로 그린 것이다. 정형 데이터(데이터셋 5·6)의 정답 라벨과는 무관하다.
--ai-model 을 주면 CV 파트 선형 긁힘 모델(ONNX)이 검사선 주변을 실제로 추론해서,
같은 자리에서 연속으로 잡힌 긁힘을 노란 굵은 상자(AI 판정)로 그리고 이벤트 파일에 따로 기록한다 (surface_ai.py).

사용 (저장소 폴더에서, ffmpeg 필요 / pip install opencv-python numpy pillow)
  python cam/surface/make_cr7_inspection_video.py --cr7 경로/CR7-DET
  python cam/surface/make_cr7_inspection_video.py --cr7 경로/CR7-DET --seconds 30 --seed 7
  # AI 판정 포함 (pip install onnxruntime 추가, 모델은 저장소에 넣지 않는다)
  python cam/surface/make_cr7_inspection_video.py --cr7 경로/CR7-DET \
      --ai-model 경로/CV_handover/models/rtdetr_best.onnx --linear-split 경로/CV_handover/split.csv --linear-share 0.4

결과 (기본 web/public/media/ → 대시보드가 /media/... 로 바로 읽는다)
  cam01_surface.mp4          영상 (기본 1280×720, 20fps, H.264, 반복 재생용)
  cam01_surface_events.json  결함이 검사선을 지난 시각·종류·상자 (대시보드 '최근 감지 결함' 목록용)
                             + "ai": AI 판정 이벤트·라벨 일치 요약 (--ai-model 줬을 때)
"""
import argparse
import json
import math
import random
import shutil
import subprocess
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

# ── 화면 구성 ──────────────────────────────────────────────────────────────
W, H = 1280, 720
TILE = 400                     # CR7 사진 크기
OV = 56                        # 사진끼리 겹치는 폭(px) — 경계를 부드럽게
PITCH = TILE - OV              # 사진 간격
COLS = 2                       # 판 폭 방향 사진 수
STRIP_W = PITCH * COLS + OV    # 화면에 보이는 판 폭 (744px)
STRIP_X = (W - STRIP_W) // 2   # 판 왼쪽 끝 x
SCAN_Y = int(H * 0.58)         # 검사선 y

CLASSES = [  # (CR7 id, 파일 접두어, 한글, 색 BGR→RGB로 그림)
    (0, "inclusions", "개재물", (255, 99, 132)),
    (1, "dents", "덴트(눌림)", (255, 159, 64)),
    (2, "oil spots", "기름 얼룩", (255, 205, 86)),
    (3, "pits", "피트(패임)", (75, 192, 192)),
    (4, "punching", "펀칭(구멍)", (54, 162, 235)),
    (5, "linear", "선형 긁힘", (153, 102, 255)),
    (6, "macular", "반점 얼룩", (201, 203, 207)),
]
CLS_BY_ID = {c[0]: c for c in CLASSES}
CLS_EN = {0: "inclusion", 1: "dents", 2: "oil spots", 3: "pits", 4: "punching", 5: "linear", 6: "macular"}

FONT_CANDIDATES = [
    "C:/Windows/Fonts/malgunbd.ttf", "C:/Windows/Fonts/malgun.ttf",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc", "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/nanum/NanumGothicBold.ttf", "/System/Library/Fonts/AppleSDGothicNeo.ttc",
]


def font(size):
    """영상 글자용 한글 글꼴을 찾아 연다. 없으면 기본 글꼴"""
    for f in FONT_CANDIDATES:
        if Path(f).exists():
            try:
                return ImageFont.truetype(f, size, index=1 if f.endswith("CJK-Regular.ttc") else 0)
            except OSError:
                continue
    return ImageFont.load_default()


# ── 데이터 읽기 ────────────────────────────────────────────────────────────
def find_root(p: Path) -> Path:
    """CR7-DET 압축을 푼 위치 어디를 줘도 image/·label/ 이 있는 폴더를 찾는다"""
    for cand in [p, *p.rglob("*")]:
        if cand.is_dir() and (cand / "image").is_dir() and (cand / "label").is_dir():
            return cand
    raise SystemExit(f"image/ 와 label/ 폴더를 찾지 못했습니다: {p}")


def read_boxes(label_path: Path):
    """CR7-DET YOLO 라벨 파일(클래스 cx cy w h, 0~1)을 사진 픽셀 상자 목록으로 읽는다"""
    out = []
    if not label_path.exists():
        return out
    for line in label_path.read_text(encoding="utf-8", errors="ignore").splitlines():
        p = line.split()
        if len(p) != 5:
            continue
        k, x, y, w, h = int(float(p[0])), *map(float, p[1:])
        out.append((k, (x - w / 2) * TILE, (y - h / 2) * TILE, w * TILE, h * TILE))
    return out


def load_gray(path: Path):
    """사진을 흑백으로 읽고 TILE(400) 크기로 맞춘다. 못 읽으면 None"""
    im = cv2.imdecode(np.fromfile(str(path), dtype=np.uint8), cv2.IMREAD_GRAYSCALE)
    if im is None:
        return None
    if im.shape != (TILE, TILE):
        im = cv2.resize(im, (TILE, TILE), interpolation=cv2.INTER_AREA)
    return im


def normalize(im):
    """사진마다 다른 밝기·대비를 비슷하게 맞춘다 (경계가 덜 보이게)"""
    f = im.astype(np.float32)
    base = cv2.GaussianBlur(f, (0, 0), 35)          # 사진 전체의 조명 얼룩
    detail = f - base                               # 표면 질감·결함
    s = detail.std() + 1e-3
    detail *= min(1.0, 14.0 / s)                    # 질감이 너무 센 사진은 줄인다
    return np.clip(132.0 + 0.45 * (base - base.mean()) + detail, 0, 255)


def clean_tile(im, boxes):
    """결함 상자를 지워 '정상 표면'으로 만든다"""
    mask = np.zeros_like(im)
    for _, x, y, w, h in boxes:
        x0, y0 = max(0, int(x) - 6), max(0, int(y) - 6)
        x1, y1 = min(TILE, int(x + w) + 6), min(TILE, int(y + h) + 6)
        mask[y0:y1, x0:x1] = 255
    return cv2.inpaint(im, mask, 9, cv2.INPAINT_TELEA) if mask.any() else im


# ── 긴 강판 만들기 ─────────────────────────────────────────────────────────
def build_strip(root: Path, rows: int, defect_every: float, rng: random.Random, linear_allow=None, linear_share=None):
    """CR7-DET 사진을 이어 붙여 영상 한 바퀴 길이의 긴 강판 이미지를 만든다. 결함 사진과 결함을 지운 사진을 섞고, 결함 위치(강판 좌표)도 돌려준다"""
    imgs = sorted((root / "image").glob("*.jpg"))
    by_cls = {c[1]: [] for c in CLASSES}
    clean_pool = []
    for p in imgs:
        stem = p.stem
        prefix = stem.rstrip("0123456789")
        boxes = read_boxes(root / "label" / f"{stem}.txt")
        area = sum(b[3] * b[4] for b in boxes) / (TILE * TILE)
        if prefix in by_cls and boxes and not (prefix == "linear" and linear_allow is not None and p.name not in linear_allow):
            by_cls[prefix].append((p, boxes, area))
        # 정상 표면 재료: 결함이 작고 구멍(펀칭)이 아닌 사진
        if boxes and area < 0.05 and prefix not in ("punching", "macular", "dents"):
            clean_pool.append((p, boxes))
    if not clean_pool:
        raise SystemExit("정상 표면을 만들 사진이 부족합니다")

    # 결함 칸 배치: 대략 defect_every 줄마다 1칸, 종류는 돌아가며 (모든 종류가 한 번 이상 나오게)
    n_def = max(len(CLASSES), int(rows / defect_every))
    slots = sorted(rng.sample(range(1, rows - 1), min(n_def, rows - 2)))
    order = [c[1] for c in CLASSES]
    rng.shuffle(order)
    plan = {}
    for i, r in enumerate(slots):
        prefix = order[i % len(order)]
        if linear_share and by_cls["linear"] and (i >= len(order)) and rng.random() < linear_share:
            prefix = "linear"           # AI 시연용: 선형 긁힘 칸을 더 자주 (모든 종류 한 번씩은 먼저 나온다)
        if not by_cls[prefix]:
            prefix = "linear" if by_cls["linear"] else next(k for k in order if by_cls[k])
        cands = [c for c in by_cls[prefix] if c[2] < 0.35] or by_cls[prefix]
        p, boxes, _ = rng.choice(cands)
        plan[(r, rng.randrange(COLS))] = (p, boxes, prefix)

    L = rows * PITCH                       # 강판 전체 길이 (끝과 처음이 이어짐)
    acc = np.zeros((L, STRIP_W), np.float32)
    wsum = np.zeros((L, STRIP_W), np.float32)
    ramp = np.minimum(np.arange(TILE) + 1, np.arange(TILE)[::-1] + 1).astype(np.float32)
    ramp = np.clip(ramp / OV, 0.02, 1.0)
    wtile = np.outer(ramp, ramp)
    defects = []                            # (y, x, w, h, cls_id, tile_key) — 강판 좌표

    for r in range(rows):
        for c in range(COLS):
            if (r, c) in plan:
                p, boxes, prefix = plan[(r, c)]
                im = load_gray(p)
                for k, bx, by, bw, bh in boxes:
                    defects.append((r * PITCH + by, c * PITCH + bx, bw, bh, k, f"{r}-{c}", p.name))
            else:
                p, boxes = rng.choice(clean_pool)
                im = clean_tile(load_gray(p), boxes)
                if rng.random() < 0.5:
                    im = im[:, ::-1]
                if rng.random() < 0.5:
                    im = im[::-1, :]
            t = normalize(im)
            y0, x0 = r * PITCH, c * PITCH
            ys = (np.arange(TILE) + y0) % L        # 마지막 줄은 첫 줄과 겹쳐 이어진다
            acc[ys, x0:x0 + TILE] += t * wtile
            wsum[ys, x0:x0 + TILE] += wtile
    strip = (acc / np.maximum(wsum, 1e-3)).astype(np.float32)
    # 판 폭 방향 조명 얼룩(가운데 밝고 가장자리 어두움)
    xs = np.linspace(-1, 1, STRIP_W)
    strip *= (1.0 - 0.10 * xs ** 2)[None, :]
    return np.clip(strip, 0, 255).astype(np.uint8), defects, L


# ── 프레임 그리기 ──────────────────────────────────────────────────────────
def background():
    """강판 양옆 롤러 테이블 무늬가 있는 배경 화면"""
    bg = np.zeros((H, W, 3), np.uint8)
    bg[:] = (14, 20, 28)
    # 판 양쪽 롤러 테이블 무늬
    for y in range(0, H, 36):
        cv2.line(bg, (0, y), (STRIP_X - 14, y), (28, 36, 46), 2)
        cv2.line(bg, (STRIP_X + STRIP_W + 14, y), (W, y), (28, 36, 46), 2)
    return bg


def main():
    """명령줄 인자를 받아 시뮬레이션 영상(mp4)과 이벤트 파일(json)을 만든다"""
    ap = argparse.ArgumentParser()
    ap.add_argument("--cr7", required=True, help="CR7-DET 압축을 푼 폴더 (image/, label/ 이 들어 있는 곳 또는 그 위)")
    ap.add_argument("--out", default="web/public/media", help="결과 폴더")
    ap.add_argument("--name", default="cam01_surface")
    ap.add_argument("--title", default="CAM-01 · S5 출측 표면검사",
                    help="영상 왼쪽 위 글자. 스탠드별 카메라: 예) \"CAM-03 · S3 출측 표면검사\"")
    ap.add_argument("--seconds", type=float, default=60)
    ap.add_argument("--fps", type=int, default=20)
    ap.add_argument("--speed", type=float, default=150, help="화면에서 판이 흐르는 속도(px/s)")
    ap.add_argument("--defect-every", type=float, default=2.4, help="결함 칸 간격(줄). 작을수록 결함이 자주 나옴")
    ap.add_argument("--seed", type=int, default=20261208)
    ap.add_argument("--crf", type=int, default=28)
    ap.add_argument("--ai-model", help="선형 긁힘 ONNX (rtdetr_best.onnx 또는 yolo_best.onnx). 주면 AI 판정을 영상에 넣는다")
    ap.add_argument("--ai-conf", type=float, default=None, help="기준값 (기본 RT-DETR 0.50 / YOLO 0.20)")
    ap.add_argument("--ai-min-hits", type=int, default=2, help="같은 자리에서 몇 번 잡혀야 확정 감지로 볼지")
    ap.add_argument("--ai-every", type=float, default=0.5, help="추론 간격(초). 판이 이 시간 동안 speed×초 만큼 흐른다")
    ap.add_argument("--linear-split", help="CV_handover/split.csv. 주면 선형 긁힘 칸은 test 사진만 쓴다 (모델이 학습한 사진 제외)")
    ap.add_argument("--linear-share", type=float, default=None, help="결함 칸 중 선형 긁힘 비율(0~1). 기본은 7종 돌아가며")
    a = ap.parse_args()

    if not shutil.which("ffmpeg"):
        raise SystemExit("ffmpeg가 필요합니다 (PATH에서 찾지 못함)")
    rng = random.Random(a.seed)
    nrng = np.random.default_rng(a.seed)
    root = find_root(Path(a.cr7))
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)

    frames = int(round(a.seconds * a.fps))
    rows = max(8, round(a.speed * a.seconds / PITCH))
    speed = rows * PITCH / a.seconds       # 정확히 한 바퀴가 영상 길이와 같도록 속도 보정
    linear_allow = None
    if a.linear_split:
        import csv
        with open(a.linear_split, encoding="utf-8") as f:
            linear_allow = {r["file"] for r in csv.DictReader(f) if r["split"].strip() == "test"}
    strip, defects, L = build_strip(root, rows, a.defect_every, rng, linear_allow, a.linear_share)
    strip2 = np.vstack([strip, strip])     # 끝→처음 이어 보기용

    # 결함 묶음(같은 사진·같은 종류)이 검사선을 처음 지나는 시각 → 이벤트
    # 화면 y = SCAN_Y 에 강판 좌표 s 가 오는 시각: off(t) = (L - speed*t) mod L, 화면 y = s - off
    groups = {}
    for (sy, sx, bw, bh, k, key, fname) in defects:
        g = groups.setdefault((key, k), {"cls": k, "file": fname, "boxes": [], "y_bottom": -1})
        g["boxes"].append((sy, sx, bw, bh))
        g["y_bottom"] = max(g["y_bottom"], sy + bh)
    events = []
    for (key, k), g in groups.items():
        # 판은 아래로 흐른다 → 상자 아래쪽 끝이 먼저 검사선에 닿는다
        t = ((g["y_bottom"] - SCAN_Y) - (L - 0)) / -speed
        t = t % a.seconds
        g["t"] = t
        events.append({"t": round(t, 2), "cls": k, "cls_en": CLS_EN[k], "cls_ko": CLS_BY_ID[k][2],
                       "boxes": len(g["boxes"]), "source": g["file"]})
    events.sort(key=lambda e: e["t"])

    f_title, f_hud, f_small, f_big = font(22), font(18), font(15), font(30)
    bg = background()
    vig = np.zeros((H, STRIP_W), np.float32)
    yy = np.linspace(-1, 1, H)[:, None]
    vig[:] = 1.0 - 0.18 * yy ** 2
    blur_k = max(1, int(speed / a.fps * 0.35)) | 1

    def make_view(t, noise_rng):
        """오버레이 없는 판 화면 (흑백 H×STRIP_W) — AI는 이것만 본다"""
        off = (L - speed * t) % L
        o = int(off)
        view = strip2[o:o + H].astype(np.float32)
        if blur_k > 1:
            view = cv2.blur(view, (1, blur_k))
        view = view * vig + noise_rng.normal(0, 1.6, view.shape).astype(np.float32)
        return np.clip(view, 0, 255).astype(np.uint8), off

    ai = None
    if a.ai_model:
        from surface_ai import SurfaceAI
        ai = SurfaceAI(a.ai_model, STRIP_W, L, SCAN_Y, conf=a.ai_conf, min_hits=a.ai_min_hits)
        ai_step = max(1, round(a.ai_every * a.fps))
        # 반복 재생이므로, 0초에 이미 화면에 있는 긁힘도 '앞 바퀴'에서 본 것으로 이어지게 미리 돌려 둔다
        wrng = np.random.default_rng(a.seed + 1)
        warm = int(math.ceil((H / speed) / (ai_step / a.fps)))
        for k in range(warm, 0, -1):
            tw = -k * ai_step / a.fps
            v, off_w = make_view(tw, wrng)
            ai.infer(v, off_w, tw)
        ai_name = "RT-DETR-L" if ai.kind == "rtdetr" else "YOLOv8s"
        print(f"AI 판정: {ai_name} · conf {ai.conf} · 연속 {ai.min_hits}회 · {a.ai_every}초마다 · 조각 {len(ai.xs)}장")
    AI_COL = (255, 214, 0)

    def ai_visible(tr, t):
        """AI 확정 상자를 영상 시각 t에 보여 줄지 (반복 재생 경계를 넘는 경우 포함)"""
        te = tr["confirm_t"] % a.seconds
        if tr["confirm_t"] < 0:          # 앞 바퀴에서 확정 → 영상 처음부터 보이고, 끝무렵 같은 시각부터 다시 보인다
            return t >= te or t < a.seconds / 2
        return t >= tr["confirm_t"]

    cmd = ["ffmpeg", "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}",
           "-r", str(a.fps), "-i", "-", "-c:v", "libx264", "-preset", "veryfast", "-crf", str(a.crf),
           "-pix_fmt", "yuv420p", "-g", str(a.fps * 2), "-movflags", "+faststart",
           str(out / f"{a.name}.mp4")]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    counts = {c[0]: 0 for c in CLASSES}

    for fi in range(frames):
        t = fi / a.fps
        view, off = make_view(t, nrng)
        if ai is not None and fi % ai_step == 0:
            ai.infer(view, off, t)

        frame = bg.copy()
        frame[:, STRIP_X:STRIP_X + STRIP_W] = cv2.cvtColor(view, cv2.COLOR_GRAY2RGB)
        # 판 가장자리 반사
        cv2.line(frame, (STRIP_X, 0), (STRIP_X, H), (190, 205, 220), 2)
        cv2.line(frame, (STRIP_X + STRIP_W, 0), (STRIP_X + STRIP_W, H), (190, 205, 220), 2)

        img = Image.fromarray(frame)
        d = ImageDraw.Draw(img, "RGBA")
        # 검사선
        d.rectangle([STRIP_X, SCAN_Y - 1, STRIP_X + STRIP_W, SCAN_Y + 1], fill=(63, 210, 181, 230))
        d.rectangle([STRIP_X, SCAN_Y - 18, STRIP_X + STRIP_W, SCAN_Y + 18], fill=(63, 210, 181, 22))
        d.text((STRIP_X + STRIP_W + 18, SCAN_Y - 11), "검사선", font=f_small, fill=(63, 210, 181))

        # 화면에 보이는 결함 중 검사선을 이미 지난 것만 상자 표시 (같은 사진·같은 종류는 이름표 1개)
        seen_now = 0
        for (key, k), g in groups.items():
            col = CLS_BY_ID[k][3]
            shown = []
            for (sy, sx, bw, bh) in g["boxes"]:
                for wrap in (0, L):
                    y = sy + wrap - off
                    if y + bh < 0 or y > H or y + bh < SCAN_Y:   # 화면 밖이거나 아직 검사선 전
                        continue
                    x = STRIP_X + sx
                    pad = 3 + max(0, (12 - min(bw, bh)) / 2)        # 아주 작은 결함도 상자가 보이게
                    box = [x - pad, y - pad, x + bw + pad, y + bh + pad]
                    d.rectangle(box, outline=col + (255,), width=2)
                    shown.append(box)
            if shown:
                seen_now += len(shown)
                top = min(shown, key=lambda b: b[1])
                label = CLS_BY_ID[k][2] + (f" ×{len(shown)}" if len(shown) > 1 else "")
                tw = d.textlength(label, font=f_small)
                lx = min(max(STRIP_X, top[0]), STRIP_X + STRIP_W - tw - 12)
                ty = top[1] - 23 if top[1] - 23 > 50 else top[3] + 2
                d.rectangle([lx, ty, lx + tw + 12, ty + 21], fill=col + (230,))
                d.text((lx + 6, ty + 1), label, font=f_small, fill=(10, 14, 20))

        # AI 판정 상자 (노란 굵은 상자 + 점수). 라벨 이름표와 겹치지 않게 이름표는 상자 오른쪽에
        ai_now, ai_tags = [], []
        if ai is not None:
            for tr in ai.confirmed():
                if not ai_visible(tr, t):
                    continue
                x1, y1, x2, y2 = tr["box"]
                for wrap in (-L, 0, L):
                    sy1, sy2 = y1 + wrap - off, y2 + wrap - off
                    if sy2 < 0 or sy1 > H:
                        continue
                    bx = [STRIP_X + x1 - 5, sy1 - 5, STRIP_X + x2 + 5, sy2 + 5]
                    d.rectangle(bx, outline=AI_COL + (255,), width=3)
                    lab = f"AI 긁힘 {tr['score'] * 100:.0f}%"
                    tw = d.textlength(lab, font=f_small)
                    lx = bx[2] + 4 if bx[2] + tw + 16 < STRIP_X + STRIP_W else bx[0] - tw - 16
                    ly = min(max(50, bx[1]), H - 60)
                    while any(lx < r[2] and lx + tw + 12 > r[0] and ly < r[3] and ly + 21 > r[1] for r in ai_tags) and ly < H - 60:
                        ly += 24                       # 이름표끼리 겹치면 아래로 비킨다
                    ai_tags.append((lx, ly, lx + tw + 12, ly + 21))
                    d.rectangle([lx, ly, lx + tw + 12, ly + 21], fill=AI_COL + (235,))
                    d.text((lx + 6, ly + 1), lab, font=f_small, fill=(10, 14, 20))
                    ai_now.append(tr)

        # 누적 건수 (이번 바퀴에서 지금까지 지난 이벤트)
        for k in counts:
            counts[k] = 0
        past = [e for e in events if e["t"] <= t]
        for e in past:
            counts[e["cls"]] += 1

        # 위쪽 HUD
        d.rectangle([0, 0, W, 46], fill=(8, 14, 22, 215))
        d.text((16, 11), a.title, font=f_title, fill=(232, 240, 248))
        rec = (255, 80, 80) if (fi // (a.fps // 2)) % 2 == 0 else (120, 40, 40)
        d.ellipse([W - 210, 17, W - 198, 29], fill=rec)
        d.text((W - 190, 12), f"LIVE  {int(t // 60):02d}:{t % 60:05.2f}", font=f_hud, fill=(232, 240, 248))
        d.text((400, 14), "냉연 강판 · 압연 방향 ↓", font=f_small, fill=(150, 170, 190))

        # 왼쪽: 종류별 누적
        px, py = 16, 70
        d.rounded_rectangle([px - 6, py - 10, STRIP_X - 22, py + 30 + 26 * len(CLASSES) + (60 if ai else 0)], 10, fill=(8, 14, 22, 190))
        d.text((px, py - 4), "결함 종류 · 누적", font=f_small, fill=(150, 170, 190))
        for i, (cid, _, ko, col) in enumerate(CLASSES):
            yy0 = py + 24 + i * 26
            d.rectangle([px, yy0 + 4, px + 12, yy0 + 16], fill=col)
            d.text((px + 20, yy0), ko, font=f_small, fill=(220, 228, 236))
            d.text((STRIP_X - 60, yy0), f"{counts[cid]:>3}", font=f_small, fill=(232, 240, 248))
        if ai is not None:
            yy0 = py + 24 + len(CLASSES) * 26 + 8
            n_ai = sum(1 for tr in ai.confirmed() if 0 <= tr["confirm_t"] <= t)
            d.line([px, yy0 - 4, STRIP_X - 30, yy0 - 4], fill=(60, 72, 86), width=1)
            d.rectangle([px - 1, yy0 + 3, px + 13, yy0 + 17], outline=AI_COL, width=3)
            d.text((px + 20, yy0), f"AI 선형 긁힘", font=f_small, fill=AI_COL)
            d.text((STRIP_X - 60, yy0), f"{n_ai:>3}", font=f_small, fill=AI_COL)
            d.text((px + 20, yy0 + 22), f"{ai_name} · {ai.conf:.2f}", font=f_small, fill=(150, 170, 190))

        # 오른쪽: 최근 감지
        rx = STRIP_X + STRIP_W + 22
        d.rounded_rectangle([rx - 6, 60, W - 12, 60 + 34 + 30 * 6], 10, fill=(8, 14, 22, 190))
        d.text((rx, 66), "최근 감지", font=f_small, fill=(150, 170, 190))
        for i, e in enumerate(reversed(past[-6:])):
            yy0 = 92 + i * 30
            col = CLS_BY_ID[e["cls"]][3]
            d.rectangle([rx, yy0 + 5, rx + 10, yy0 + 15], fill=col)
            d.text((rx + 18, yy0), f"{int(e['t'] // 60):02d}:{e['t'] % 60:04.1f}  {e['cls_ko']}", font=f_small,
                   fill=(232, 240, 248) if i else (255, 255, 255))
        # 방금 감지 강조
        if past and t - past[-1]["t"] < 1.2:
            e = past[-1]
            col = CLS_BY_ID[e["cls"]][3]
            msg = f"결함 감지 · {e['cls_ko']}"
            tw = d.textlength(msg, font=f_big)
            bx = (W - tw) // 2 - 18
            d.rounded_rectangle([bx, H - 118, bx + tw + 36, H - 70], 12, fill=(8, 14, 22, 220), outline=col + (255,), width=2)
            d.text((bx + 18, H - 114), msg, font=f_big, fill=col)

        if ai is not None:
            fresh = [tr for tr in ai.confirmed() if 0 <= t - tr["confirm_t"] < 1.2]
            if fresh:
                tr = max(fresh, key=lambda x: x["confirm_t"])
                msg = f"AI 감지 · 선형 긁힘 {tr['score'] * 100:.0f}%"
                tw = d.textlength(msg, font=f_hud)
                bx = (W - tw) // 2 - 14
                d.rounded_rectangle([bx, 58, bx + tw + 28, 92], 10, fill=(8, 14, 22, 225), outline=AI_COL + (255,), width=2)
                d.text((bx + 14, 64), msg, font=f_hud, fill=AI_COL)

        # 아래쪽 안내
        d.rectangle([0, H - 34, W, H], fill=(8, 14, 22, 215))
        d.text((16, H - 28), "시뮬레이션 영상 · 색 상자 = CR7-DET 라벨 · 노란 굵은 상자 = AI 모델 판정(선형 긁힘)" if ai
               else "시뮬레이션 영상 · CR7-DET 사진·라벨 기준 (모델 판정 아님)", font=f_small, fill=(150, 170, 190))
        d.text((W - 300, H - 28), f"화면 결함 {seen_now}개 · 이번 바퀴 {len(past)}건", font=f_small, fill=(150, 170, 190))

        proc.stdin.write(np.asarray(img.convert("RGB")).tobytes())
    proc.stdin.close()
    if proc.wait() != 0:
        raise SystemExit("ffmpeg 인코딩 실패")

    meta = {"source": "CR7-DET (cold-rolled strip surface defects, YOLO labels)", "seconds": a.seconds, "fps": a.fps,
            "loop": True, "scan_line_y": SCAN_Y, "size": [W, H], "seed": a.seed,
            "camera": a.title, "note": "상자는 CR7-DET 라벨을 그린 것 (모델 판정 아님)",
            "classes": [{"id": c[0], "en": CLS_EN[c[0]], "ko": c[2], "color": "#%02x%02x%02x" % c[3]} for c in CLASSES],
            "events": events}
    if ai is not None:
        label_boxes = [[sx, sy, sx + bw, sy + bh] for (sy, sx, bw, bh, k, *_r) in defects if k == 5]
        summary = ai.match_labels(label_boxes)
        ai_events = sorted(({"t": round(tr["confirm_t"] % a.seconds, 2), "score": round(tr["score"], 3),
                             "label_match": tr["label_match"], "hits": tr["hits"],
                             "box": [round(v - (L if tr["box"][1] >= L else 0), 1) for v in tr["box"]]}
                            for tr in ai.confirmed()), key=lambda e: e["t"])
        meta["note"] = "색 상자는 CR7-DET 라벨, 노란 상자는 AI 모델(선형 긁힘) 판정"
        meta["ai"] = {"model": ai_name, "file": Path(a.ai_model).name, "kind": ai.kind, "target": "linear",
                      "target_ko": "선형 긁힘", "conf": ai.conf, "min_hits": ai.min_hits, "every_s": a.ai_every,
                      "linear_from": "test split only" if linear_allow is not None else "all",
                      "summary": summary, "events": ai_events}
        print(f"AI 요약: 라벨 긁힘 상자 {summary['label_boxes']}개 중 {summary['label_found']}개 감지 · "
              f"AI 확정 {summary['ai_events']}건 중 라벨 일치 {summary['ai_match']}건")
    (out / f"{a.name}_events.json").write_text(json.dumps(meta, ensure_ascii=False, indent=1), encoding="utf-8")
    mp4 = out / f"{a.name}.mp4"
    print(f"영상 {mp4} ({mp4.stat().st_size / 1e6:.1f} MB, {frames}프레임) · 결함 이벤트 {len(events)}건")


if __name__ == "__main__":
    main()
