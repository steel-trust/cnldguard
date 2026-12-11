"""선형 긁힘 검출 ONNX 추론 (CV 파트 전달 꾸러미 CV_handover/models/linear_infer.py 그대로)

ONNX 모델 하나를 감싸서, 사진 한 장 → 상자 목록을 돌려줌 (RT-DETR, YOLO 공통 출력)
필요 패키지: numpy, opencv-python, onnxruntime (CPU)
"""
import numpy as np, cv2, onnxruntime as ort

class Detector:
    """ONNX 모델 하나를 감싸서, 사진 한 장 → 상자 목록을 돌려줌 (RT-DETR, YOLO 공통 출력)"""
    def __init__(self, onnx_path, kind, imgsz=640, threads=None):
        """ONNX 모델을 CPU로 연다. kind: 'yolo' 또는 'rtdetr', imgsz: 모델 입력 크기(640), threads: CPU 스레드 수"""
        so = ort.SessionOptions()
        if threads: so.intra_op_num_threads = threads
        self.sess = ort.InferenceSession(str(onnx_path), so, providers=['CPUExecutionProvider'])
        self.inp, self.kind, self.s = self.sess.get_inputs()[0].name, kind, imgsz

    def _prep(self, img):
        """사진을 모델 입력으로 바꾼다. YOLO는 비율 유지 + 회색 여백, RT-DETR은 640×640으로 늘림. 원래 좌표로 되돌릴 배율·여백(meta)도 돌려준다"""
        h, w = img.shape[:2]; s = self.s
        if self.kind == 'rtdetr':                       # RT-DETR: 640×640으로 늘림 (Ultralytics와 같은 방식)
            x = cv2.resize(img, (s, s)); meta = (s / w, s / h, 0, 0)
        else:                                           # YOLO: 비율 유지 + 회색(114) 여백
            r = min(s / h, s / w); nw, nh = round(w * r), round(h * r)
            px, py = (s - nw) // 2, (s - nh) // 2
            x = np.full((s, s, 3), 114, np.uint8); x[py:py + nh, px:px + nw] = cv2.resize(img, (nw, nh))
            meta = (r, r, px, py)
        x = np.ascontiguousarray(x[:, :, ::-1].transpose(2, 0, 1)[None], np.float32) / 255
        return x, meta

    def __call__(self, img, conf=0.25, iou=0.7):
        """img: BGR 사진. 반환: [x1, y1, x2, y2, score] 배열 (원래 사진 픽셀 좌표)"""
        x, (rx, ry, px, py) = self._prep(img)
        out = self.sess.run(None, {self.inp: x})[0][0]
        if self.kind == 'rtdetr':                       # (300, 6): cx, cy, w, h (0~1), 점수, 클래스
            b, sc = out[:, :4] * self.s, out[:, 4]
        else:                                           # (5, 8400): cx, cy, w, h (픽셀), 점수
            out = out.T; b, sc = out[:, :4], out[:, 4]
        k = sc >= conf; b, sc = b[k], sc[k]
        xyxy = np.c_[b[:, 0] - b[:, 2] / 2, b[:, 1] - b[:, 3] / 2, b[:, 0] + b[:, 2] / 2, b[:, 1] + b[:, 3] / 2]
        if self.kind == 'yolo' and len(sc):            # YOLO만 겹친 상자 정리(NMS)
            keep = cv2.dnn.NMSBoxes(np.c_[xyxy[:, :2], xyxy[:, 2:] - xyxy[:, :2]].tolist(), sc.tolist(), conf, iou)
            keep = np.array(keep).flatten(); xyxy, sc = xyxy[keep], sc[keep]
        xyxy = (xyxy - [px, py, px, py]) / [rx, ry, rx, ry]           # 원래 사진 좌표로 되돌림
        h, w = img.shape[:2]; xyxy = xyxy.clip(0, [w, h, w, h])
        o = np.argsort(-sc)
        return np.c_[xyxy, sc][o].astype(np.float32)
