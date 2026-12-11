"""표면검사 영상에 '선형 긁힘 AI 판정'을 붙이는 도구 (CV 파트 모델 연동)

모델: CV_handover/models/rtdetr_best.onnx (RT-DETR-L, 최종) 또는 yolo_best.onnx (YOLOv8s, 예비)
  - 선형 긁힘 1종만 찾는다. 세로(압연 방향) 긁힘으로 학습 → 영상에서도 판이 위→아래로 흐르므로 방향이 맞다
  - 입력은 CR7-DET 사진과 같은 배율(400×400 조각, 1px = 1px)이어야 잘 잡는다

영상에 붙이는 방식 (실제 검사기처럼 '검사 구역'만 본다)
  1. 검사선 위아래 BAND_H px 띠를 판 폭 방향으로 400×400 조각 2장(겹침 56px)으로 잘라 추론
  2. 상자를 강판 좌표(판이 흘러도 변하지 않는 좌표)로 바꿔, 같은 자리 상자끼리 묶는다(트랙)
  3. 같은 자리에서 min_hits 번 이상 잡히면 '확정 감지' → 화면에 상자 표시 + 이벤트 기록
     (README 권장: 사진 한 장 판정이라 헛경보를 줄이려면 연속 여러 번 잡힐 때만 경보)
"""
from pathlib import Path

import numpy as np

from linear_infer import Detector

DEFAULT_CONF = {"rtdetr": 0.50, "yolo": 0.20}   # CV 파트 권장 기준값
TILE = 400


def kind_of(path):
    """모델 파일 이름으로 종류를 정한다 (이름에 yolo가 있으면 yolo, 아니면 rtdetr)"""
    return "yolo" if "yolo" in Path(path).name.lower() else "rtdetr"


def _iou(a, b):
    """두 상자의 IoU(겹친 넓이 / 합친 넓이)"""
    x1, y1 = max(a[0], b[0]), max(a[1], b[1])
    x2, y2 = min(a[2], b[2]), min(a[3], b[3])
    i = max(0.0, x2 - x1) * max(0.0, y2 - y1)
    u = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - i
    return i / u if u > 0 else 0.0


def _shift(box, dy):
    """상자를 세로로 dy만큼 옮긴다 (강판이 흘러간 만큼)"""
    return [box[0], box[1] + dy, box[2], box[3] + dy]


class SurfaceAI:
    """검사 구역 추론 + 강판 좌표 트래킹. 좌표는 모두 (x1, y1, x2, y2), 판 폭 방향 x는 판 왼쪽 끝 기준"""

    def __init__(self, onnx_path, strip_w, strip_len, scan_y, conf=None, min_hits=2, band_h=TILE, threads=None):
        """검사선 주변 띠(band_h)를 모델로 보는 추적기를 만든다. min_hits번 연속 같은 자리에서 잡혀야 확정"""
        self.kind = kind_of(onnx_path)
        self.det = Detector(onnx_path, self.kind, threads=threads)
        self.conf = DEFAULT_CONF[self.kind] if conf is None else conf
        self.min_hits = min_hits
        self.W, self.L = strip_w, strip_len
        self.y0 = max(0, scan_y - band_h // 2)
        self.band_h = band_h
        # 판 폭 방향 조각 위치: 0, …, 끝(겹쳐도 됨)
        xs = list(range(0, max(1, strip_w - TILE) + 1, TILE - 56))
        if xs[-1] + TILE < strip_w:
            xs.append(strip_w - TILE)
        self.xs = xs
        self.tracks = []     # dict(box=strip 좌표, score, hits, first_t, confirm_t, id)
        self._next = 1

    def _unwrap(self, box, ref):
        """끝과 처음이 이어진 강판이라, ref와 가장 가까운 위치로 y를 옮긴다"""
        return min((_shift(box, d) for d in (-self.L, 0, self.L)), key=lambda b: abs(b[1] - ref[1]))

    def infer(self, view_gray, off, t):
        """view_gray: 판 부분만 자른 흑백 화면 (H×strip_w, 오버레이 없는 깨끗한 영상)
        off: 화면 맨 위가 강판 좌표 어디인지. 반환: 이번에 새로 확정된 트랙 목록"""
        band = view_gray[self.y0:self.y0 + self.band_h]
        boxes = []
        for x0 in self.xs:
            crop = band[:, x0:x0 + TILE]
            if crop.shape[0] < 32:
                continue
            img = np.ascontiguousarray(np.repeat(crop[:, :, None], 3, axis=2))
            for x1, y1, x2, y2, s in self.det(img, conf=self.conf):
                boxes.append([float(x1) + x0, float(y1) + self.y0 + off, float(x2) + x0, float(y2) + self.y0 + off, float(s)])
        # 조각 겹침 부분에서 두 번 잡힌 상자 정리
        boxes.sort(key=lambda b: -b[4])
        kept = []
        for b in boxes:
            if all(_iou(b, k) < 0.4 for k in kept):
                kept.append(b)
        newly = []
        for b in kept:
            best, best_v = None, 0.0
            for tr in self.tracks:
                v = self._same(self._unwrap(b, tr["box"]), tr["box"])
                if v > best_v:
                    best, best_v = tr, v
            if best is not None:
                ub = self._unwrap(b, best["box"])
                # 긴 긁힘은 띠(400px)에 잘려 조각으로 잡히므로 같은 줄이면 이어 붙인다
                best["box"] = [min(best["box"][0], ub[0]), min(best["box"][1], ub[1]),
                               max(best["box"][2], ub[2]), max(best["box"][3], ub[3])]
                best["hits"] += 1
                best["score"] = max(best["score"], b[4])
                if best["confirm_t"] is None and best["hits"] >= self.min_hits:
                    best["confirm_t"] = t
                    newly.append(best)
            else:
                tr = {"id": self._next, "box": list(b[:4]), "score": b[4], "hits": 1, "first_t": t,
                      "confirm_t": t if self.min_hits <= 1 else None}
                self._next += 1
                self.tracks.append(tr)
                if tr["confirm_t"] is not None:
                    newly.append(tr)
        self._merge()
        return [tr for tr in newly if tr in self.tracks]

    def _merge(self):
        """자라난 트랙끼리 같은 긁힘이 되면 하나로 합친다 (먼저 생긴 트랙에 합침)"""
        i = 0
        while i < len(self.tracks):
            a = self.tracks[i]
            j = i + 1
            while j < len(self.tracks):
                b = self.tracks[j]
                ub = self._unwrap(b["box"], a["box"])
                if self._same(ub, a["box"], gap=0):
                    a["box"] = [min(a["box"][0], ub[0]), min(a["box"][1], ub[1]),
                                max(a["box"][2], ub[2]), max(a["box"][3], ub[3])]
                    a["hits"] += b["hits"]
                    a["score"] = max(a["score"], b["score"])
                    cts = [c for c in (a["confirm_t"], b["confirm_t"]) if c is not None]
                    a["confirm_t"] = min(cts) if cts else (a["first_t"] if a["hits"] >= self.min_hits else None)
                    del self.tracks[j]
                else:
                    j += 1
            i += 1

    @staticmethod
    def _same(b, tb, gap=40):
        """같은 긁힘인지: 판 폭(x) 방향으로 겹치고, 길이(y) 방향으로 겹치거나 gap px 이내로 이어지면 같은 것.
        반환: 0(다름) 또는 x 겹침 비율(클수록 같은 줄)"""
        xo = min(b[2], tb[2]) - max(b[0], tb[0])
        narrow = max(1.0, min(b[2] - b[0], tb[2] - tb[0]))
        if xo / narrow < 0.5:
            return 0.0
        if b[1] > tb[3] + gap or tb[1] > b[3] + gap:
            return 0.0
        return xo / narrow

    def confirmed(self):
        """확정된 긁힘 추적 목록"""
        return [t for t in self.tracks if t["confirm_t"] is not None]

    def match_labels(self, label_boxes):
        """label_boxes: 강판 좌표 (x1,y1,x2,y2) 선형 긁힘 정답 상자. 트랙마다 정답과 겹치는지 표시하고 요약을 돌려준다"""
        hit_label = set()
        for tr in self.confirmed():
            tr["label_match"] = False
            for j, lb in enumerate(label_boxes):
                b = self._unwrap(tr["box"], lb)
                # 긁힘은 가늘고 길어 IoU가 낮게 나오기 쉬움 → 겹침 넓이 / 작은 상자 넓이 로 판정
                x1, y1, x2, y2 = max(b[0], lb[0]), max(b[1], lb[1]), min(b[2], lb[2]), min(b[3], lb[3])
                inter = max(0, x2 - x1) * max(0, y2 - y1)
                small = min((b[2] - b[0]) * (b[3] - b[1]), (lb[2] - lb[0]) * (lb[3] - lb[1])) or 1
                if inter / small >= 0.3:
                    tr["label_match"] = True
                    hit_label.add(j)
        conf = self.confirmed()
        return {"label_boxes": len(label_boxes), "label_found": len(hit_label),
                "ai_events": len(conf), "ai_match": sum(t["label_match"] for t in conf)}
