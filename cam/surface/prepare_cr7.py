"""CR7-DET를 YOLO 학습 폴더로 정리한다 (cr7_split.csv의 분할을 그대로 따름)

사용 (저장소 폴더에서): python cam/surface/prepare_cr7.py
결과: data/cr7_yolo/ (git에 올리지 않음)
"""
import csv
import shutil
from pathlib import Path

SRC = Path("data/CR7-DET/CR7-DET")          # CR7-DET 원본 (image/, label/)
SPLIT = Path("out/surface/cr7_split.csv")   # 영상 생성기가 쓴 분할표
DST = Path("data/cr7_yolo")
NAMES = ["inclusion", "dents", "oil_spot", "pits", "punching", "linear", "macular"]


def main():
    counts = {}
    with SPLIT.open(encoding="utf-8") as f:
        for r in csv.DictReader(f):
            img = SRC / "image" / r["image"]
            lab = SRC / "label" / (Path(r["image"]).stem + ".txt")
            if not img.exists() or not lab.exists():
                continue
            for kind, src in (("images", img), ("labels", lab)):
                d = DST / kind / r["split"]
                d.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src, d / src.name)
            counts[r["split"]] = counts.get(r["split"], 0) + 1

    lines = [f"path: {DST.resolve().as_posix()}",
             "train: images/train", "val: images/val", "test: images/test", "names:"]
    lines += [f"  {i}: {n}" for i, n in enumerate(NAMES)]
    (DST / "data.yaml").write_text("\n".join(lines) + "\n", encoding="utf-8")

    print("사진 수:", counts)
    print("설정 파일:", DST / "data.yaml")


if __name__ == "__main__":
    main()