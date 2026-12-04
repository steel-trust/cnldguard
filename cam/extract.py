"""실제 설비 영상에서 대시보드용 카메라 영상 추출

긴 원본 영상(휴대폰 촬영, 유튜브 등에서 받은 파일)에서 필요한 구간만 잘라
감지기가 바로 쓸 수 있는 형태(H.264 mp4, 작은 해상도, 일정한 fps)로 바꾼다.
감지 영역(ROI)을 정할 수 있도록 샘플 프레임 이미지도 함께 뽑는다.

사용 예 (ffmpeg 필요):
  python extract.py 원본.mp4 out/s3_real.mp4 --start 00:01:10 --end 00:02:10
  python extract.py 원본.mp4 out/s3_real.mp4 --start 70 --duration 60 --width 960 --fps 15 --frames 6

결과:
  out/s3_real.mp4            감지기·스트림용 영상 (소리 없음)
  out/s3_real_frames/*.jpg   구간에서 고르게 뽑은 샘플 프레임 (ROI 정할 때 참고)
"""
import argparse
import shutil
import subprocess
import sys
from pathlib import Path


def run(cmd):
    print('$', ' '.join(str(c) for c in cmd))
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        sys.exit(f'실패:\n{r.stderr[-1500:]}')
    return r.stdout


def probe_duration(path: Path) -> float:
    out = run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', str(path)])
    return float(out.strip())


def main():
    ap = argparse.ArgumentParser(description='대시보드용 카메라 영상 추출')
    ap.add_argument('src', type=Path, help='원본 영상')
    ap.add_argument('out', type=Path, help='결과 mp4')
    ap.add_argument('--start', default='0', help='시작 위치 (초 또는 HH:MM:SS)')
    g = ap.add_mutually_exclusive_group()
    g.add_argument('--end', help='끝 위치 (초 또는 HH:MM:SS)')
    g.add_argument('--duration', type=float, help='길이(초)')
    ap.add_argument('--width', type=int, default=960, help='가로 크기 (세로는 비율 유지, 짝수로 맞춤)')
    ap.add_argument('--fps', type=int, default=15, help='초당 프레임 (감지·스트림에는 10~15면 충분)')
    ap.add_argument('--frames', type=int, default=6, help='샘플 프레임 개수 (0이면 생략)')
    args = ap.parse_args()

    if not shutil.which('ffmpeg'):
        sys.exit('ffmpeg가 없습니다. ffmpeg를 설치하세요.')
    if not args.src.exists():
        sys.exit(f'원본이 없습니다: {args.src}')
    args.out.parent.mkdir(parents=True, exist_ok=True)

    span = ['-to', args.end] if args.end else (['-t', str(args.duration)] if args.duration else [])
    # -ss를 -i 앞에 두면 빠르게 찾아가고, 재인코딩하므로 프레임 단위로 정확하게 잘린다
    run(['ffmpeg', '-y', '-hide_banner', '-loglevel', 'error', '-ss', args.start, '-i', str(args.src), *span,
         '-an',                                                   # 소리 제거
         '-vf', f'scale={args.width}:-2,fps={args.fps}',          # 크기·fps 통일
         '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
         '-movflags', '+faststart',                               # 웹에서 바로 재생되도록 앞부분에 색인
         str(args.out)])
    dur = probe_duration(args.out)
    print(f'영상 저장: {args.out}  ({dur:.1f}초, 가로 {args.width}px, {args.fps}fps)')

    if args.frames > 0:
        fdir = args.out.with_name(args.out.stem + '_frames')
        fdir.mkdir(exist_ok=True)
        for k in range(args.frames):
            t = dur * (k + 0.5) / args.frames
            run(['ffmpeg', '-y', '-hide_banner', '-loglevel', 'error', '-ss', f'{t:.2f}', '-i', str(args.out),
                 '-frames:v', '1', '-q:v', '3', str(fdir / f'frame_{k + 1:02d}_{t:05.1f}s.jpg')])
        print(f'샘플 프레임 {args.frames}장: {fdir}')


if __name__ == '__main__':
    main()
