"""ml 테스트 공통: ml/ 폴더를 import 경로에 넣는다 (정답 라벨 CSV·모델 파일 없이 도는 테스트만 여기 둔다)"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
