# data/ — 원본 CSV 자리 (git 밖)

이 폴더의 CSV는 git에 올리지 않습니다(`.gitignore`).

- `docker compose up` 때 `init`이 Zenodo에서 파일 5(`tcm5_dataset_5.csv`)를 받아 여기에 둡니다.
- 라벨 있는 학습용 파일 3·4·5는 이 폴더가 아니라 `.env`의 `TRAIN_DATA_DIR`에 둡니다(로컬 학습 PC).
- 파일 6과 그 정답은 QA만 보관합니다.

출처: [TCM dataset, Zenodo 11469702](https://zenodo.org/records/11469702) (CC BY 4.0)
