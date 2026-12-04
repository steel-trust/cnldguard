"""작업롤 경보 촬영 사진을 YOLO로 판정한다 → 카메라 확인 / 기타 결함 / 미확인

센서(작업롤 모델)가 점검이라고 한 코일을 카메라가 찍은 사진에서
  - 롤 원인 결함(dents, linear)이 보이면  → confirmed  (카메라 확인)
  - 다른 결함만 보이면                  → other      (기타 결함)
  - 아무것도 안 보이면                  → missing    (카메라 미확인: 센서 오판 가능성)
판정 결과 사진(박스 표시)과 표를 저장하고, 생성기가 남긴 정답(camera_visible)과 비교해 채점한다.

사용 (저장소 폴더에서, cv 환경):
  python cam/surface/judge_captures.py --model runs/detect/cr7_v1/weights/best.pt
결과: out/surface/judged/*.jpg, out/surface/judged.csv (git에 올리지 않음)
성능은 '생성 영상 기준'이다.
"""
import argparse
import csv
import json
from pathlib import Path

import cv2

NAMES = ["inclusion", "dents", "oil_spot", "pits", "punching", "linear", "macular"]
ROLL_CLASSES = {"dents", "linear"}


def to_original(box, w):
    """반시계 90° 돌린 사진의 박스(x0,y0,x1,y1)를 원래 사진 좌표로 되돌린다 (원래 폭 = w)"""
    x0, y0, x1, y1 = box
    return int(w - 1 - y1), int(x0), int(w - 1 - y0), int(x1)


def main():
    ap = argparse.ArgumentParser(description="작업롤 경보 촬영 사진 판정")
    ap.add_argument("--model", default="runs/detect/cr7_v1/weights/best.pt")
    ap.add_argument("--out", default="out/surface", help="영상 생성기 결과 폴더")
    ap.add_argument("--conf", type=float, default=0.25, help="이 확신도 이상인 박스만 결함으로 본다")
    args = ap.parse_args()

    from ultralytics import YOLO
    model = YOLO(args.model)
    out = Path(args.out)
    judged_dir = out / "judged"
    judged_dir.mkdir(parents=True, exist_ok=True)

    rows = []
    for cap_csv in sorted(out.glob("*_captures.csv")):
        with cap_csv.open(encoding="utf-8") as f:
            rows += list(csv.DictReader(f))
    if not rows:
        raise SystemExit(f"촬영 기록(*_captures.csv)이 없습니다: {out}")

    results = []
    for r in rows:
        img = cv2.imread(str(out / r["image"]))
        h, w = img.shape[:2]
        # CR7-DET는 압연 방향이 세로 → 학습 때와 같은 방향으로 돌려서 판정
        rotated = cv2.rotate(img, cv2.ROTATE_90_COUNTERCLOCKWISE)
        pred = model.predict(rotated, imgsz=416, conf=args.conf, device="cpu", verbose=False)[0]

        found = []
        for xyxy, cls, conf in zip(pred.boxes.xyxy.tolist(), pred.boxes.cls.tolist(), pred.boxes.conf.tolist()):
            x0, y0, x1, y1 = to_original(xyxy, w)
            found.append({"defect": NAMES[int(cls)], "conf": round(float(conf), 3),
                          "x": x0, "y": y0, "w": x1 - x0, "h": y1 - y0})

        if any(b["defect"] in ROLL_CLASSES for b in found):
            status = "confirmed"
        elif found:
            status = "other"
        else:
            status = "missing"

        # 결과 사진: 찾은 박스 + 판정 문구 (정답 박스는 그리지 않는다)
        shown = img.copy()
        for b in found:
            color = (0, 0, 255) if b["defect"] in ROLL_CLASSES else (0, 200, 255)
            cv2.rectangle(shown, (b["x"], b["y"]), (b["x"] + b["w"], b["y"] + b["h"]), color, 1)
            cv2.putText(shown, f"{b['defect']} {b['conf']:.2f}", (b["x"], max(10, b["y"] - 3)),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.35, color, 1, cv2.LINE_AA)
        label = {"confirmed": "CAMERA: ROLL DEFECT", "other": "CAMERA: OTHER DEFECT",
                 "missing": "CAMERA: NOT CONFIRMED"}[status]
        cv2.putText(shown, f"D5-{int(r['row_num']):05d}  {label}", (4, 12),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.38, (255, 255, 255), 1, cv2.LINE_AA)
        img_out = judged_dir / f"{int(r['row_num']):05d}.jpg"
        cv2.imwrite(str(img_out), shown)

        truth = int(r["camera_visible"])
        results.append({"row_num": r["row_num"], "sensor_prob": r["sensor_prob"], "camera_status": status,
                        "truth_visible": truth, "correct": int((status == "confirmed") == bool(truth)),
                        "image": str(img_out.relative_to(out)), "defects_json": json.dumps(found, ensure_ascii=False)})
        print(f"  D5-{int(r['row_num']):05d}  센서 {float(r['sensor_prob']):.2f}  카메라 {status:<9}  "
              f"정답 {'보임' if truth else '없음'}  {'O' if results[-1]['correct'] else 'X'}  "
              + ", ".join(f"{b['defect']} {b['conf']:.2f}" for b in found))

    with (out / "judged.csv").open("w", newline="", encoding="utf-8") as f:
        wr = csv.DictWriter(f, fieldnames=list(results[0]))
        wr.writeheader()
        wr.writerows(results)

    n = len(results)
    ok = sum(r["correct"] for r in results)
    tp = sum(1 for r in results if r["camera_status"] == "confirmed" and r["truth_visible"])
    fn = sum(1 for r in results if r["camera_status"] != "confirmed" and r["truth_visible"])
    fp = sum(1 for r in results if r["camera_status"] == "confirmed" and not r["truth_visible"])
    tn = n - tp - fn - fp
    print(f"\n촬영 {n}장: 맞음 {ok} / 틀림 {n - ok}  (생성 영상 기준)")
    print(f"  흔적 있음 → 확인 {tp}, 놓침 {fn}   |   흔적 없음 → 잘못 확인 {fp}, 미확인 {tn}")
    print(f"결과: {out / 'judged.csv'}, {judged_dir}")


if __name__ == "__main__":
    main()