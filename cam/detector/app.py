"""CAM-AI: 선형 긁힘 검출 API (CV 파트 ONNX 모델을 서버에서 바로 돌린다)

  GET  /api/cam-ai/health   모델 이름·기준값·준비 여부
  POST /api/cam-ai/detect   사진 1장(multipart 'image') → 선형 긁힘 상자 목록

- 로그인한 사용자만 쓸 수 있다: 받은 쿠키로 api 컨테이너의 /api/auth/me 를 물어본다
- 모델은 저장소에 넣지 않는다(*.onnx 무시). 서버의 models/cv/ 에 두고 볼륨으로 연결한다
- CR7-DET 사진(400×400)과 같은 배율에서 학습했으므로, 큰 사진은 400×400 조각으로 나눠 추론하고 합친다
- CPU를 혼자 다 쓰지 않도록 한 번에 한 장씩만 추론한다
"""
import os
import sys
import threading
import time
from pathlib import Path

import cv2
import httpx
import numpy as np
from fastapi import FastAPI, File, HTTPException, Request, UploadFile

_here = Path(__file__).resolve().parent
sys.path[:0] = [str(_here), str(_here.parent / "surface")]   # 컨테이너: 같은 폴더 / 저장소에서 직접 실행: cam/surface
from linear_infer import Detector  # noqa: E402

MODEL_PATH = os.environ.get("CAM_AI_MODEL", "/models/rtdetr_best.onnx")
KIND = "yolo" if "yolo" in Path(MODEL_PATH).name.lower() else "rtdetr"
CONF = float(os.environ.get("CAM_AI_CONF", "0.50" if KIND == "rtdetr" else "0.20"))
THREADS = int(os.environ.get("CAM_AI_THREADS", "2"))
AUTH_URL = os.environ.get("CAM_AI_AUTH_URL", "http://api:8000/api/auth/me")   # 빈 값이면 로그인 검사 생략(로컬 시험용)
MAX_BYTES = 8 * 1024 * 1024
TILE, STEP, MAX_TILES = 400, 344, 16

app = FastAPI(title="ColdGuard CAM-AI", docs_url="/api/cam-ai/docs", openapi_url="/api/cam-ai/openapi.json")
_lock = threading.Lock()
_det = None
_err = None


def detector():
    """YOLO 판정기를 처음 쓸 때 한 번만 연다. 못 열면 오류를 기억하고 503을 돌려준다"""
    global _det, _err
    if _det is None and _err is None:
        try:
            _det = Detector(MODEL_PATH, KIND, threads=THREADS)
        except Exception as e:  # 모델 파일이 없을 때도 health는 응답한다
            _err = f"{type(e).__name__}: {e}"
    if _det is None:
        raise HTTPException(503, f"모델을 불러오지 못했습니다 ({MODEL_PATH}): {_err}")
    return _det


async def require_login(request: Request):
    """대시보드 로그인 확인: 받은 쿠키로 API의 /api/auth/me를 불러 본다. AUTH_URL이 없으면(로컬) 통과"""
    if not AUTH_URL:
        return {"username": "local"}
    cookie = request.headers.get("cookie")
    if not cookie:
        raise HTTPException(401, "로그인이 필요합니다")
    async with httpx.AsyncClient(timeout=5) as c:
        r = await c.get(AUTH_URL, headers={"cookie": cookie})
    if r.status_code != 200:
        raise HTTPException(401, "로그인이 필요합니다")
    return r.json()


def _starts(n):
    """큰 사진을 TILE 크기로 잘라 볼 때 시작 위치들 (STEP 간격, 마지막 조각이 끝에 닿게)"""
    if n <= TILE:
        return [0]
    xs = list(range(0, n - TILE + 1, STEP))
    if xs[-1] + TILE < n:
        xs.append(n - TILE)
    return xs


def _nms(boxes, thr=0.4):
    """겹치는 상자 정리: 점수 높은 순으로 남기고 IoU가 thr 넘게 겹치는 상자는 버린다"""
    boxes = sorted(boxes, key=lambda b: -b[4])
    kept = []
    for b in boxes:
        ok = True
        for k in kept:
            x1, y1, x2, y2 = max(b[0], k[0]), max(b[1], k[1]), min(b[2], k[2]), min(b[3], k[3])
            i = max(0, x2 - x1) * max(0, y2 - y1)
            u = (b[2] - b[0]) * (b[3] - b[1]) + (k[2] - k[0]) * (k[3] - k[1]) - i
            if u > 0 and i / u >= thr:
                ok = False
                break
        if ok:
            kept.append(b)
    return kept


def run(img, conf):
    """사진 → [[x1,y1,x2,y2,score], ...] (원래 사진 좌표). 큰 사진은 400 조각으로"""
    det = detector()
    h, w = img.shape[:2]
    scale = 1.0
    if len(_starts(w)) * len(_starts(h)) > MAX_TILES:            # 너무 크면 줄여서 조각 수를 제한
        scale = min(1.0, (STEP * 3 + TILE) / max(w, h))
        img = cv2.resize(img, (round(w * scale), round(h * scale)), interpolation=cv2.INTER_AREA)
        h, w = img.shape[:2]
    out = []
    for y0 in _starts(h):
        for x0 in _starts(w):
            crop = np.ascontiguousarray(img[y0:y0 + TILE, x0:x0 + TILE])
            for x1, y1, x2, y2, s in det(crop, conf=conf):
                out.append([(float(x1) + x0) / scale, (float(y1) + y0) / scale,
                            (float(x2) + x0) / scale, (float(y2) + y0) / scale, float(s)])
    return _nms(out), len(_starts(h)) * len(_starts(w))


@app.get("/api/cam-ai/health")
def health():
    """상태 확인: 모델을 열 수 있는지와 모델 파일 정보"""
    ready = _det is not None
    if not ready and Path(MODEL_PATH).exists():
        try:
            detector()
            ready = True
        except HTTPException:
            pass
    return {"ready": ready, "model": "RT-DETR-L" if KIND == "rtdetr" else "YOLOv8s", "file": Path(MODEL_PATH).name,
            "kind": KIND, "conf": CONF, "target": "linear", "target_ko": "선형 긁힘", "error": _err}


@app.post("/api/cam-ai/detect")
async def detect(request: Request, image: UploadFile = File(...), conf: float | None = None):
    """'사진으로 AI 검사': 올린 사진(8MB 이하)을 조각내 YOLO로 판정하고 상자 목록을 돌려준다 (로그인 필요)"""
    user = await require_login(request)
    data = await image.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise HTTPException(413, "사진은 8MB 이하만 받습니다")
    img = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)    # 흑백 사진도 3채널로 읽음
    if img is None:
        raise HTTPException(400, "사진을 읽지 못했습니다 (jpg·png)")
    c = CONF if conf is None else min(0.95, max(0.05, conf))
    t0 = time.perf_counter()
    with _lock:
        boxes, tiles = run(img, c)
    ms = round((time.perf_counter() - t0) * 1000)
    h, w = img.shape[:2]
    return {"model": "RT-DETR-L" if KIND == "rtdetr" else "YOLOv8s", "kind": KIND, "conf": c,
            "width": w, "height": h, "tiles": tiles, "ms": ms, "user": user.get("username"),
            "boxes": [{"x1": round(b[0], 1), "y1": round(b[1], 1), "x2": round(b[2], 1), "y2": round(b[3], 1),
                       "score": round(b[4], 3)} for b in boxes],
            "note": "선형 긁힘 1종만 찾는다. 세로(압연 방향) 긁힘으로 학습한 모델이라 가로 긁힘은 사진을 90° 돌려서 넣을 것"}
