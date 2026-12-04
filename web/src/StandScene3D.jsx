import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Maximize2, Minus, Plus } from 'lucide-react';
import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';

const STATUS_NAME = { normal: '라벨 정상', pending: '수신 대기', warning: '라벨 이상' };
const STATUS_COLOR = { normal: 0x1fb89a, pending: 0xe8a325, warning: 0xe5484d };

// 압연 라인 배치 (x 좌표). 스탠드 간격을 넓혀 롤과 사이 레일(롤러 테이블)이 잘 보이게 한다.
const STAND_X = [-16, -8, 0, 8, 16];
const PAYOFF_X = -25.5;
const RECOILER_X = 25.5;
const PASS_LINE = 3.0;          // 스트립(판재)이 지나가는 높이
const WORK_R = 0.56;            // 작업롤 반지름
const BACKUP_R = 0.88;          // 보강롤 반지름
const ROLL_LEN = 3.6;           // 롤 몸통 길이 (z)
const HOUSING_Z = 2.15;         // 조작측(+)·구동측(-) 하우징 위치
const STRIP_W = 2.5;

// 탠덤 압연기는 뒤 스탠드로 갈수록 판이 얇아져 속도가 빨라진다 (시각 표현용 비율).
const SPEED_RATIO = [1, 1.18, 1.38, 1.58, 1.78];
const BASE_SURFACE_SPEED = 1.15; // 재생 1배속일 때 S1 롤 표면 속도 (화면 단위/초)

/**
 * SteelTrust 5-Stand tandem cold rolling mill digital twin.
 * Geometry and animation are visual representations for monitoring UI;
 * they are not a dimensionally accurate engineering model or calibrated RPM simulation.
 *
 * playSpeed: 재생 배속. 스탠드별 speed 값이 없으면 이 배속으로 롤·레일·코일을 돌린다.
 */
// 불량 외관 (모델이 '점검'으로 판정한 코일에서만, 강도 0~1 — /api/replay/now)
//   작업롤: 롤 표면이 녹슨 색으로 변하고 손상 자국 + 붉은 발광
//   베어링: 초크(축받이)가 주황색으로 과열 + 열기 + 스탠드 진동
//   전기  : 모터 발광 깜빡임 + 스파크 + 롤 회전 흔들림
//   압하  : 스탠드를 나온 판이 물결 모양으로 출렁임
// 멈춰 있을 때(재생 정지)는 효과도 움직이지 않는다 → 카메라 CV가 '정지'로 판정할 수 있다
const DEFECT_DOMAINS = ['workroll', 'bearing', 'electrical', 'reduction'];
const C_RUST = new THREE.Color(0x8d5a45);
const C_HOT = new THREE.Color(0xe0661f);

// variant='camera': 같은 3D 모델을 선택한 스탠드 앞 카메라 시점(원근)으로 그린다. 매 프레임 onFrame(canvas)으로 넘겨 CV가 분석한다
function StandScene3D({ stands = [], selected, onSelect, onOpen, running = false, connected = false, playSpeed = 1,
  defects = null, variant = 'overview', cameraStand = 'S1', onFrame = null }) {
  const mount = useRef(null);
  const api = useRef({});
  const popover = useRef(null);
  const [hover, setHover] = useState(null);
  const [tooltip, setTooltip] = useState({ x: 0, y: 0 });
  const [error, setError] = useState(false);
  const [zoom, setZoom] = useState(1);

  useEffect(() => {
    const host = mount.current;
    if (!host) return undefined;

    const isCam = api.current.variant === 'camera';
    let renderer;
    try {
      // 카메라 시점은 그린 화면을 CV가 바로 읽으므로 그리기 버퍼를 남겨 둔다
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: !isCam, powerPreference: 'high-performance', preserveDrawingBuffer: isCam });
    } catch {
      setError(true);
      return undefined;
    }

    // 터치 기기(휴대폰·태블릿)는 화면 밀도가 높아 픽셀 수가 많다 → 상한을 조금 낮춰 GPU 부담을 줄인다
    const coarsePointer = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, coarsePointer ? 1.5 : 1.7));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    // 그림자는 매 프레임 다시 계산하지 않는다. 움직이는 것은 축 기준으로 도는 원통(롤·코일)과
    // 그림자를 만들지 않는 표시(castShadow:false)뿐이라 그림자 모양이 바뀌지 않는다.
    // 선택 테두리처럼 그림자에 영향을 주는 변화가 있을 때만 needsUpdate로 다시 계산한다.
    renderer.shadowMap.autoUpdate = false;
    renderer.shadowMap.needsUpdate = true;
    if (isCam) renderer.setClearColor(0x111a24, 1);   // 카메라: 어두운 공장 실내
    else renderer.setClearColor(0xffffff, 0);         // 배경은 CSS(흰색)가 담당
    host.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    scene.background = null;
    if (isCam) scene.fog = new THREE.Fog(0x111a24, 18, 40);
    // 금속(크롬 롤·강철 코일)이 검게 보이지 않도록 스튜디오 반사 환경을 입힌다
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envTarget = pmrem.fromScene(new RoomEnvironment(), 0.04);
    scene.environment = envTarget.texture;
    scene.environmentIntensity = 0.85;
    pmrem.dispose();

    // 비스듬한 위쪽 시점: 스탠드 사이 공간으로 롤 몸통과 레일이 보이도록 한다.
    const camera = isCam ? new THREE.PerspectiveCamera(31, 16 / 9, 0.1, 200) : new THREE.OrthographicCamera(-43, 43, 18.5, -18.5, 0.1, 220);
    // 카메라 시점: 조작측 앞 비스듬한 위에서 스탠드 하나를 크게 (CCTV 설치 위치 느낌)
    let camIndex = -1;
    const placeCamera = () => {
      const i = Math.max(0, Math.min(4, Number(String(api.current.cameraStand || 'S1').slice(1)) - 1));
      if (i === camIndex) return false;
      camIndex = i;
      const x = STAND_X[i];
      camera.position.set(x + 6.4, 6.6, 13.6);
      camera.lookAt(x + 0.7, 2.7, -0.4);
      dirty = true;
      return true;
    };
    // 화면 맞춤 범위: 넓은 화면은 코일까지 라인 전체, 좁은 화면은 S1~S5 중심으로 크게
    const FIT_FULL = new THREE.Box3(new THREE.Vector3(-27.8, -0.2, -5.4), new THREE.Vector3(27.8, 8.0, 3.6));
    const FIT_STANDS = new THREE.Box3(new THREE.Vector3(-19.6, -0.2, -5.4), new THREE.Vector3(19.6, 8.0, 3.6));
    const FIT_PADDING = 1.03;
    const cornersOf = (box) => {
      const list = [];
      for (const x of [box.min.x, box.max.x]) for (const y of [box.min.y, box.max.y]) for (const z of [box.min.z, box.max.z]) list.push(new THREE.Vector3(x, y, z));
      return list;
    };
    const fitFull = cornersOf(FIT_FULL);
    const fitStands = cornersOf(FIT_STANDS);
    const view = { aspect: 2.2, zoom: 1, panX: 0, panY: 0, base: null };
    // 렌더 필요 표시: 화면이 바뀌는 일(확대·이동·크기 변경·선택·상태 변화)이 있을 때만 true
    let dirty = true;
    const ZOOM_MIN = 0.7; // 100% 아래로 줄이면 코일까지 라인 전체가 보인다
    const ZOOM_MAX = 3.5;
    const applyView = () => {
      if (isCam) return;
      const b = view.base;
      if (!b) return;
      const w = b.width / view.zoom;
      const h = b.height / view.zoom;
      // 확대한 만큼만 이동 가능 (빈 공간으로 벗어나지 않게)
      const maxX = (b.width - w) / 2 + b.width * 0.08;
      const maxY = (b.height - h) / 2 + b.height * 0.08;
      view.panX = view.zoom <= 1 ? 0 : Math.max(-maxX, Math.min(maxX, view.panX));
      view.panY = view.zoom <= 1 ? 0 : Math.max(-maxY, Math.min(maxY, view.panY));
      const cx = b.cx + view.panX;
      const cy = b.cy + view.panY;
      camera.left = cx - w / 2;
      camera.right = cx + w / 2;
      camera.top = cy + h / 2;
      camera.bottom = cy - h / 2;
      camera.updateProjectionMatrix();
      dirty = true;
    };
    const setView = (aspect = view.aspect) => {
      view.aspect = aspect;
      if (isCam) {
        camera.aspect = aspect;
        camera.updateProjectionMatrix();
        camIndex = -1;
        placeCamera();
        return;
      }
      camera.position.set(9, 19, 46);
      camera.lookAt(0, 2.6, -0.6);
      camera.updateMatrixWorld(true);
      const corners = aspect >= 2.5 ? fitFull : fitStands;
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      corners.forEach((corner) => {
        const p = corner.clone().applyMatrix4(camera.matrixWorldInverse);
        minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
        minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
      });
      const safeAspect = Math.max(aspect, 0.5);
      let width = (maxX - minX) * FIT_PADDING;
      let height = (maxY - minY) * FIT_PADDING;
      if (width / height < safeAspect) width = height * safeAspect;
      else height = width / safeAspect;
      view.base = { width, height, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2 };
      applyView();
    };
    const zoomTo = (next) => {
      view.zoom = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, next));
      applyView();
      api.current.onZoom?.(view.zoom);
    };
    api.current.view = {
      zoomIn: () => zoomTo(view.zoom * 1.3),
      zoomOut: () => zoomTo(view.zoom / 1.3),
      reset: () => { view.panX = 0; view.panY = 0; zoomTo(1); },
    };
    setView();

    // 흰 배경용 조명: 밝은 환경광 + 그림자를 만드는 주광 + 금속 반사용 보조광
    scene.add(new THREE.AmbientLight(0xffffff, 0.45));
    const hemi = new THREE.HemisphereLight(0xffffff, 0xb8c4d0, 0.7);
    hemi.position.set(0, 30, 0);
    scene.add(hemi);
    const key = new THREE.DirectionalLight(0xffffff, 2.0);
    key.position.set(-12, 26, 20);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    key.shadow.camera.left = -34;
    key.shadow.camera.right = 34;
    key.shadow.camera.top = 18;
    key.shadow.camera.bottom = -18;
    key.shadow.camera.far = 80;
    key.shadow.bias = -0.0003;
    key.shadow.radius = 4;
    scene.add(key);
    const rim = new THREE.DirectionalLight(0xd6e8ff, 1.2);
    rim.position.set(14, 12, -20);
    scene.add(rim);
    const front = new THREE.DirectionalLight(0xffffff, 0.7);
    front.position.set(4, 6, 30);
    scene.add(front);

    const metal = (color, metalness = 0.6, roughness = 0.35, extra = {}) => new THREE.MeshStandardMaterial({ color, metalness, roughness, ...extra });

    // 기계설비 채색: 블루 톤 하우징 + 연마된 강철 롤 + 건메탈 베어링 + 안전 황색
    const materials = {
      housing: metal(0x1f5a96, 0.35, 0.45),       // 하우징(스탠드 프레임): 스틸 블루
      housingDark: metal(0x163e6a, 0.35, 0.5),    // 상·하부 빔
      base: metal(0x2c3e50, 0.4, 0.6),            // 베이스·솔플레이트: 다크 슬레이트
      workRoll: metal(0xe9eef3, 1.0, 0.14),       // 작업롤: 연마 크롬
      backupRoll: metal(0xa7b3bf, 0.95, 0.26),    // 보강롤: 강철
      rollMark: metal(0x2a7fd4, 0.3, 0.4, { emissive: 0x0b3d75, emissiveIntensity: 0.35 }), // 회전 표시선
      rollEnd: metal(0x1677d2, 0.45, 0.35),       // 롤 끝면 플레이트
      rollEndMark: metal(0xffffff, 0.1, 0.4, { emissive: 0xffffff, emissiveIntensity: 0.25 }),
      chock: metal(0x4b5866, 0.55, 0.45),         // 초크(베어링 블록): 건메탈
      chrome: metal(0xd5dde5, 1.0, 0.18),
      motor: metal(0x24507a, 0.45, 0.45),
      motorCap: metal(0x8d9aa7, 0.8, 0.3),
      yellow: metal(0xf2b705, 0.2, 0.5),
      railBeam: metal(0x0f4c8a, 0.4, 0.4),        // 레일(롤러 테이블) 프레임: 진한 블루
      railTop: metal(0x58a6ec, 0.5, 0.3, { emissive: 0x1b5fa3, emissiveIntensity: 0.25 }),
      roller: metal(0xc9d3dd, 1.0, 0.2),          // 레일 롤러: 강철
      coil: metal(0xbfc9d3, 1.0, 0.22),
      coilEdge: metal(0x8e9aa6, 0.95, 0.3),
      dark: metal(0x22303d, 0.5, 0.55),
      pad: new THREE.MeshStandardMaterial({ color: 0xe9eef3, metalness: 0.0, roughness: 0.95 }),
      padEdge: new THREE.MeshStandardMaterial({ color: 0xd2dbe4, metalness: 0.0, roughness: 0.9 }),
    };

    const addBox = (parent, size, position, material, options = {}) => {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(...size), material);
      mesh.position.set(...position);
      if (options.rotation) mesh.rotation.set(...options.rotation);
      mesh.castShadow = options.castShadow !== false;
      mesh.receiveShadow = options.receiveShadow !== false;
      parent.add(mesh);
      return mesh;
    };
    const addCylinderZ = (parent, radius, length, position, material, segments = 48) => {
      const mesh = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, length, segments), material);
      mesh.rotation.x = Math.PI / 2;
      mesh.position.set(...position);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      parent.add(mesh);
      return mesh;
    };
    const addCylinderY = (parent, radius, length, position, material, segments = 32) => {
      const mesh = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, length, segments), material);
      mesh.position.set(...position);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      parent.add(mesh);
      return mesh;
    };
    const labelSprite = (parent, text, position, scale = [2.5, 0.68]) => {
      const canvas = document.createElement('canvas');
      canvas.width = 300; canvas.height = 82;
      const ctx = canvas.getContext('2d');
      ctx.beginPath(); ctx.roundRect ? ctx.roundRect(4, 4, 292, 74, 37) : ctx.rect(4, 4, 292, 74);
      ctx.fillStyle = '#ffffff'; ctx.fill();
      ctx.lineWidth = 4; ctx.strokeStyle = '#c9dcef'; ctx.stroke();
      ctx.fillStyle = '#163e6a'; ctx.font = '800 32px Inter, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(text, 150, 43);
      const texture = new THREE.CanvasTexture(canvas);
      texture.colorSpace = THREE.SRGBColorSpace;
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, depthTest: false, toneMapped: false }));
      sprite.position.set(...position); sprite.scale.set(scale[0], scale[1], 1); sprite.renderOrder = 15;
      parent.add(sprite);
      return sprite;
    };

    const factory = new THREE.Group();
    scene.add(factory);

    // 바닥: 흰 배경 위에 그림자만 받는 면 + 라인 아래 연회색 패드와 안전선
    const shadowFloor = new THREE.Mesh(new THREE.PlaneGeometry(140, 70), new THREE.ShadowMaterial({ opacity: 0.16 }));
    shadowFloor.rotation.x = -Math.PI / 2;
    shadowFloor.position.y = -0.02;
    shadowFloor.receiveShadow = true;
    factory.add(shadowFloor);
    addBox(factory, [60, 0.14, 10.4], [0, -0.07, -0.6], materials.pad, { castShadow: false });
    addBox(factory, [60.4, 0.1, 10.8], [0, -0.1, -0.6], materials.padEdge, { castShadow: false });
    for (const z of [3.9, -5.1]) addBox(factory, [58, 0.02, 0.12], [0, 0.005, z], materials.yellow, { castShadow: false });
    for (let x = -27; x <= 27; x += 3) addBox(factory, [0.9, 0.02, 0.12], [x, 0.005, 4.35], materials.yellow, { castShadow: false });

    // ---------- 레일(롤러 테이블) + 스트립 ----------
    // 스트립이 지나가는 구간: 페이오프 → S1 → … → S5 → 리코일러. 스탠드 내부는 롤이 담당한다.
    const STAND_HALF = 2.45;
    const segments = [];
    const edges = [PAYOFF_X + 1.3, ...STAND_X.flatMap(x => [x - STAND_HALF, x + STAND_HALF]), RECOILER_X - 1.3];
    for (let k = 0; k < edges.length; k += 2) segments.push([edges[k], edges[k + 1]]);

    const rollerGeo = new THREE.CylinderGeometry(0.2, 0.2, STRIP_W + 0.5, 28);
    const rollerCapGeo = new THREE.CylinderGeometry(0.1, 0.1, STRIP_W + 1.1, 12);
    const tableRollers = []; // { mesh, seg }
    const stripTextures = [];
    const stripMeshes = [];  // 구간별 판 (압하 이상이면 물결 판으로 바꿔 보여 준다)

    // 스트립 표면 텍스처: 가로 결 + 파란 기준선 (움직임이 눈에 보이도록)
    const stripCanvas = document.createElement('canvas');
    stripCanvas.width = 256; stripCanvas.height = 64;
    {
      const ctx = stripCanvas.getContext('2d');
      const grad = ctx.createLinearGradient(0, 0, 0, 64);
      grad.addColorStop(0, '#d7dee5'); grad.addColorStop(0.5, '#f4f7fa'); grad.addColorStop(1, '#cfd8e1');
      ctx.fillStyle = grad; ctx.fillRect(0, 0, 256, 64);
      ctx.fillStyle = 'rgba(120,140,160,0.18)';
      for (let x = 0; x < 256; x += 16) ctx.fillRect(x, 0, 2, 64);
      ctx.fillStyle = '#2a7fd4';
      ctx.fillRect(0, 0, 18, 64);           // 진행 표시 띠
      ctx.fillStyle = 'rgba(42,127,212,0.35)';
      ctx.fillRect(128, 26, 60, 12);
    }

    segments.forEach(([x0, x1], seg) => {
      const length = x1 - x0;
      const cx = (x0 + x1) / 2;
      // 테이블 프레임: 양쪽 레일 빔(진한 블루) + 상단 하이라이트 + 다리
      for (const z of [-(STRIP_W / 2 + 0.42), STRIP_W / 2 + 0.42]) {
        addBox(factory, [length, 0.42, 0.26], [cx, PASS_LINE - 0.5, z], materials.railBeam);
        addBox(factory, [length, 0.07, 0.3], [cx, PASS_LINE - 0.26, z], materials.railTop, { castShadow: false });
      }
      const legs = Math.max(2, Math.round(length / 2.4) + 1);
      for (let l = 0; l < legs; l++) {
        const x = x0 + 0.35 + (length - 0.7) * (l / (legs - 1));
        for (const z of [-(STRIP_W / 2 + 0.42), STRIP_W / 2 + 0.42]) addBox(factory, [0.24, PASS_LINE - 0.65, 0.24], [x, (PASS_LINE - 0.65) / 2, z], materials.base);
        addBox(factory, [0.18, 0.18, STRIP_W + 0.84], [x, 0.55, 0], materials.base);
      }
      // 롤러: 0.75 간격, 회전 표시선이 붙은 강철 롤러
      const count = Math.max(2, Math.floor((length - 0.5) / 0.75));
      for (let r = 0; r < count; r++) {
        const x = x0 + 0.4 + (length - 0.8) * (count === 1 ? 0.5 : r / (count - 1));
        const pivot = new THREE.Group();
        pivot.position.set(x, PASS_LINE - 0.25, 0);
        const body = new THREE.Mesh(rollerGeo, materials.roller);
        body.rotation.x = Math.PI / 2; body.castShadow = true; body.receiveShadow = true;
        pivot.add(body);
        const shaft = new THREE.Mesh(rollerCapGeo, materials.dark);
        shaft.rotation.x = Math.PI / 2;
        pivot.add(shaft);
        addBox(pivot, [0.06, 0.07, STRIP_W + 0.52], [0, 0.18, 0], materials.rollMark, { castShadow: false });
        factory.add(pivot);
        tableRollers.push({ pivot, seg });
      }
      // 스트립
      const texture = new THREE.CanvasTexture(stripCanvas);
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.wrapS = THREE.RepeatWrapping;
      texture.repeat.set(length / 2.6, 1);
      stripTextures.push(texture);
      const stripMat = new THREE.MeshStandardMaterial({ map: texture, metalness: 0.75, roughness: 0.25 });
      const strip = new THREE.Mesh(new THREE.BoxGeometry(length, 0.07, STRIP_W), stripMat);
      strip.position.set(cx, PASS_LINE - 0.01, 0);
      strip.receiveShadow = true;
      factory.add(strip);
      // 압하 이상용 물결 판 (평소엔 숨김): 같은 텍스처를 써서 판이 흐르는 모습은 그대로
      const waveGeo = new THREE.PlaneGeometry(length, STRIP_W, 72, 1);
      const wave = new THREE.Mesh(waveGeo, new THREE.MeshStandardMaterial({ map: texture, metalness: 0.75, roughness: 0.25, side: THREE.DoubleSide }));
      wave.rotation.x = -Math.PI / 2;
      wave.position.set(cx, PASS_LINE + 0.03, 0);
      wave.visible = false;
      factory.add(wave);
      stripMeshes.push({ strip, wave, base: Float32Array.from(waveGeo.attributes.position.array), x0, length, phase: 0, amp: 0 });
    });

    // 스탠드 안: 판이 상·하 작업롤 사이(롤 바이트)를 지나 다음 레일로 이어진다
    const standStripTextures = [];
    STAND_X.forEach((x) => {
      const length = STAND_HALF * 2;
      const texture = new THREE.CanvasTexture(stripCanvas);
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.wrapS = THREE.RepeatWrapping;
      texture.repeat.set(length / 2.6, 1);
      standStripTextures.push(texture);
      const strip = new THREE.Mesh(new THREE.BoxGeometry(length, 0.06, STRIP_W), new THREE.MeshStandardMaterial({ map: texture, metalness: 0.75, roughness: 0.25 }));
      strip.position.set(x, PASS_LINE - 0.01, 0);
      strip.receiveShadow = true;
      factory.add(strip);
      // 입·출측 가이드: 레일 빔이 롤 바로 앞까지 이어지도록 짧은 가이드 플레이트
      for (const side of [-1, 1]) {
        const gx = x + side * (STAND_HALF - 0.75);
        for (const z of [-(STRIP_W / 2 + 0.42), STRIP_W / 2 + 0.42]) {
          addBox(factory, [1.5, 0.3, 0.22], [gx, PASS_LINE - 0.44, z], materials.railBeam);
          addBox(factory, [1.5, 0.06, 0.26], [gx, PASS_LINE - 0.26, z], materials.railTop, { castShadow: false });
        }
        addBox(factory, [1.3, 0.08, STRIP_W + 0.2], [gx, PASS_LINE - 0.1, 0], materials.dark);
      }
    });

    // ---------- 페이오프 / 리코일러 코일 ----------
    const coils = [];
    const addCoil = (x, label, outer) => {
      const group = new THREE.Group();
      group.position.x = x;
      factory.add(group);
      const cy = PASS_LINE - outer;
      addBox(group, [3.4, 0.5, 4.2], [0, 0.25, -0.6], materials.base);
      addBox(group, [0.55, cy + 0.2, 0.7], [0, (cy + 0.2) / 2 + 0.3, -2.2], materials.housing); // 맨드릴 지지대 (구동측)
      addBox(group, [1.4, 1.4, 1.6], [0, cy, -3.2], materials.motor);
      addCylinderZ(group, 0.5, 0.3, [0, cy, -4.1], materials.motorCap, 32);
      const spin = new THREE.Group();
      spin.position.set(0, cy, 0);
      group.add(spin);
      // 코일: 바깥 감김(강철) + 측면 링 + 회전 표시선
      const coilBody = new THREE.Mesh(new THREE.CylinderGeometry(outer, outer, STRIP_W, 64, 1, true), materials.coil);
      coilBody.rotation.x = Math.PI / 2; coilBody.castShadow = true; coilBody.receiveShadow = true;
      spin.add(coilBody);
      for (const z of [-STRIP_W / 2, STRIP_W / 2]) {
        const face = new THREE.Mesh(new THREE.RingGeometry(0.5, outer, 64), materials.coilEdge);
        face.position.z = z;
        if (z < 0) face.rotation.y = Math.PI;
        spin.add(face);
        for (let k = 0; k < 3; k++) {
          const ring = new THREE.Mesh(new THREE.RingGeometry(0.62 + k * (outer - 0.62) / 3, 0.64 + k * (outer - 0.62) / 3, 64), materials.dark);
          ring.position.z = z + (z > 0 ? 0.002 : -0.002);
          if (z < 0) ring.rotation.y = Math.PI;
          spin.add(ring);
        }
        addBox(spin, [0.16, outer - 0.5, 0.02], [0, (outer + 0.5) / 2, z + (z > 0 ? 0.01 : -0.01)], materials.rollMark, { castShadow: false });
      }
      addCylinderZ(spin, 0.5, STRIP_W + 2.0, [0, 0, -0.6], materials.chrome, 36); // 맨드릴
      for (let k = 0; k < 3; k++) addBox(spin, [0.14, 0.95, 0.12], [0, 0, STRIP_W / 2 + 0.25], materials.dark, { rotation: [0, 0, (k * Math.PI) / 3] });
      labelSprite(group, label, [0, PASS_LINE + 1.2, 0], [3.0, 0.82]);
      coils.push({ spin, radius: outer });
    };
    addCoil(PAYOFF_X, 'PAY-OFF', 1.35);
    addCoil(RECOILER_X, 'RECOILER', 1.15);

    // ---------- 스탠드 ----------
    const rollSets = [];
    const standsGroup = [];
    const defectParts = [];   // 스탠드별 불량 표현용 재질·부품

    // 발광 점(열기·스파크)용 둥근 텍스처
    const glowTexture = (inner, outer) => {
      const c = document.createElement('canvas'); c.width = c.height = 64;
      const g = c.getContext('2d'), grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
      grad.addColorStop(0, inner); grad.addColorStop(0.35, outer); grad.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = grad; g.fillRect(0, 0, 64, 64);
      const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace;
      return tex;
    };
    const heatTex = glowTexture('rgba(255,236,180,1)', 'rgba(255,110,20,0.75)');
    const sparkTex = glowTexture('rgba(255,255,255,1)', 'rgba(140,220,255,0.8)');
    const spotMat = metal(0x3a241a, 0.2, 0.9, { emissive: 0x6a1500, emissiveIntensity: 0.6 });
    const fxSprite = (parent, tex, position, scale) => {
      const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false }));
      sp.position.set(...position); sp.scale.set(scale, scale, 1); sp.visible = false; sp.userData.fx = true;
      parent.add(sp);
      return sp;
    };
    const clickable = [];
    const indicatorMats = [];
    const highlightMats = [];
    const nameplates = [];
    const selectionFrames = [];

    // 롤 = 회전 축(pivot) + 몸통 + 회전 표시선 + 양끝 넥. pivot.rotation.z 로 돌린다.
    const makeRoll = (group, y, radius, material, isWork) => {
      const pivot = new THREE.Group();
      pivot.position.set(0, y, 0);
      group.add(pivot);
      const body = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, ROLL_LEN, 64), material);
      body.rotation.x = Math.PI / 2;
      body.castShadow = true; body.receiveShadow = true;
      pivot.add(body);
      // 몸통 위 회전 표시선 2줄 (롤이 도는 것이 보이도록)
      for (const a of [0, Math.PI]) {
        const mark = addBox(pivot, [0.09, 0.05, ROLL_LEN - 0.2], [Math.sin(a) * radius, Math.cos(a) * radius, 0], materials.rollMark, { castShadow: false });
        mark.rotation.z = -a;
      }
      // 넥: 구동측은 하우징 안, 조작측은 하우징 앞으로 살짝 나와 롤 끝면이 보이게 한다
      addCylinderZ(pivot, radius * 0.55, 0.5, [0, 0, -(ROLL_LEN / 2 + 0.25)], materials.chrome, 32);
      addCylinderZ(pivot, radius * 0.6, 0.85, [0, 0, ROLL_LEN / 2 + 0.42], materials.chrome, 32);
      // 조작측 끝면: 블루 엔드 플레이트 + 흰 회전 표시 (정면에서 회전이 보임)
      const endZ = ROLL_LEN / 2 + 0.86;
      addCylinderZ(pivot, radius * 0.82, 0.08, [0, 0, endZ], materials.rollEnd, 48);
      addBox(pivot, [radius * 1.5, radius * 0.2, 0.04], [0, 0, endZ + 0.06], materials.rollEndMark, { castShadow: false });
      addCylinderZ(pivot, radius * 0.18, 0.1, [0, 0, endZ + 0.07], materials.dark, 20);
      if (isWork) {
        // 구동측 스핀들 + 유니버설 조인트 (작업롤과 함께 회전)
        addCylinderZ(pivot, 0.17, 2.4, [0, 0, -(ROLL_LEN / 2 + 1.55)], materials.chrome, 20);
        addBox(pivot, [0.5, 0.18, 0.32], [0, 0, -(ROLL_LEN / 2 + 0.75)], materials.dark);
        addBox(pivot, [0.18, 0.5, 0.32], [0, 0, -(ROLL_LEN / 2 + 2.75)], materials.dark);
      }
      return { pivot, radius, isWork };
    };

    const STATUS_SHORT = { normal: '정상', pending: '대기', warning: '이상' };
    const pinMat = new THREE.MeshStandardMaterial({ color: 0x1677d2, metalness: 0.2, roughness: 0.5 });
    const makeNameplate = (index, group) => {
      const canvas = document.createElement('canvas');
      canvas.width = 400; canvas.height = 132;
      const ctx = canvas.getContext('2d');
      const texture = new THREE.CanvasTexture(canvas);
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.anisotropy = 4;
      const labelY = TOP_Y + 1.25;
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, depthTest: false, depthWrite: false, toneMapped: false }));
      sprite.position.set(0, labelY, 0);
      sprite.scale.set(3.5, 1.155, 1);
      sprite.renderOrder = 20;
      group.add(sprite);
      // 태그와 롤을 잇는 핀
      const pinTop = labelY - 0.5;
      const pinBottom = ROLL_Y[0] + BACKUP_R + 0.06;
      addCylinderY(group, 0.035, pinTop - pinBottom, [0, (pinTop + pinBottom) / 2, 0], pinMat, 10);
      const dot = new THREE.Mesh(new THREE.SphereGeometry(0.09, 16, 12), pinMat);
      dot.position.set(0, pinBottom, 0);
      group.add(dot);
      let previous = '';
      return (chosen, statusColor, statusText) => {
        const key = `${chosen}-${statusColor}-${statusText}`;
        if (key === previous) return;
        previous = key;
        ctx.clearRect(0, 0, 400, 132);
        const round = (x, y, w, h, r) => {
          ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r);
          ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r);
          ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
        };
        const hex = `#${statusColor.toString(16).padStart(6, '0')}`;
        // 그림자
        round(12, 16, 376, 104, 52); ctx.fillStyle = 'rgba(22,62,106,0.16)'; ctx.fill();
        // 본체
        round(8, 8, 376, 104, 52);
        ctx.fillStyle = chosen ? '#1677d2' : '#ffffff'; ctx.fill();
        ctx.lineWidth = chosen ? 0 : 4; ctx.strokeStyle = '#c9dcef'; if (!chosen) ctx.stroke();
        // 상태 점
        ctx.beginPath(); ctx.arc(64, 60, 20, 0, Math.PI * 2); ctx.fillStyle = hex; ctx.fill();
        ctx.lineWidth = 5; ctx.strokeStyle = chosen ? '#ffffff' : `${hex}55`; ctx.stroke();
        // S 번호
        ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
        ctx.fillStyle = chosen ? '#ffffff' : '#163e6a'; ctx.font = '800 60px Inter, "Pretendard", sans-serif';
        ctx.fillText(`S${index + 1}`, 104, 63);
        // 구분선 + 상태 글자
        ctx.fillStyle = chosen ? 'rgba(255,255,255,0.45)' : '#d6e3f0'; ctx.fillRect(214, 34, 3, 52);
        ctx.fillStyle = chosen ? '#ffffff' : hex; ctx.font = '700 42px "Pretendard", "Malgun Gothic", sans-serif';
        ctx.fillText(statusText, 240, 63);
        texture.needsUpdate = true;
      };
    };

    // 4단 압연기: 상부 보강롤 / 상부 작업롤 / 하부 작업롤 / 하부 보강롤
    const ROLL_Y = [
      PASS_LINE + 0.05 + WORK_R * 2 + BACKUP_R,
      PASS_LINE + 0.05 + WORK_R,
      PASS_LINE - 0.05 - WORK_R,
      PASS_LINE - 0.05 - WORK_R * 2 - BACKUP_R,
    ];
    const TOP_Y = ROLL_Y[0] + BACKUP_R + 0.35;

    for (let i = 0; i < 5; i++) {
      const group = new THREE.Group();
      group.position.set(STAND_X[i], 0, 0);
      group.userData.standIndex = i;

      // 베이스(솔플레이트)
      addBox(group, [5.0, 0.36, 6.0], [0, 0.18, -0.3], materials.base);

      // 스탠드마다 따로 쓰는 재질 (불량이 난 스탠드만 색이 바뀌도록)
      const wrMat = materials.workRoll.clone();
      const chockMat = materials.chock.clone();
      const motorMat = materials.motor.clone();
      const parts = { wrMat, chockMat, motorMat, spots: [], heat: [], sparks: [], sm: { workroll: 0, bearing: 0, electrical: 0, reduction: 0 } };

      // 하우징 기둥·상부 틀 없이 롤 스택만 드러나는 오픈 구조: 하부 빔 + 초크 + 롤
      for (const z of [HOUSING_Z, -HOUSING_Z]) {
        addBox(group, [4.42, 0.45, 0.8], [0, 0.55, z], materials.housingDark);
        // 초크(베어링 블록): 구동측은 통 블록, 조작측은 좌우로 나눈 블록이라 롤 끝면이 보인다
        ROLL_Y.forEach((y, j) => {
          const r = j === 0 || j === 3 ? BACKUP_R : WORK_R;
          if (z < 0) addBox(group, [2.9, r * 1.55, 0.62], [0, y, z], chockMat);
          else for (const sx of [-1, 1]) addBox(group, [0.42, r * 1.45, 0.62], [sx * (r * 0.62 + 0.42), y, z], chockMat);
        });
      }

      // 롤
      const rollR = [BACKUP_R, WORK_R, WORK_R, BACKUP_R];
      const rollM = [materials.backupRoll, wrMat, wrMat, materials.backupRoll];
      rollSets.push(ROLL_Y.map((y, j) => makeRoll(group, y, rollR[j], rollM[j], j === 1 || j === 2)));
      // 작업롤 손상 자국 (평소엔 숨김, 롤과 함께 회전)
      [1, 2].forEach(j => {
        const pivot = rollSets[i][j].pivot;
        [0.5, 1.7, 2.6, 3.9, 5.1].forEach((a, k) => {
          const spot = addBox(pivot, [0.2, 0.05, 0.42 + 0.12 * (k % 2)], [Math.sin(a) * WORK_R, Math.cos(a) * WORK_R, -1.2 + k * 0.6], spotMat, { castShadow: false });
          spot.rotation.z = -a; spot.visible = false;
          parts.spots.push(spot);
        });
      });
      // 베어링 열기: 작업롤 초크 앞뒤
      for (const y of [ROLL_Y[1], ROLL_Y[2]]) {
        for (const sx of [-1, 1]) parts.heat.push(fxSprite(group, heatTex, [sx * (WORK_R * 0.62 + 0.42), y, HOUSING_Z + 0.45], 1.5));
        parts.heat.push(fxSprite(group, heatTex, [0, y, -HOUSING_Z - 0.45], 1.9));
      }

      // 구동측 피니언 스탠드 + 모터
      addBox(group, [1.8, 2.3, 1.3], [0, PASS_LINE, -5.0], motorMat);
      // 조작측 구동 제어반 (카메라·개요 화면에서 잘 보이는 앞쪽): 전기 이상이면 경고등·화면 깜빡임 + 단자 스파크
      const panelMat = metal(0x3a4a5c, 0.4, 0.55);
      const screenMat = new THREE.MeshStandardMaterial({ color: 0x0d2a3a, emissive: 0x1aa0d8, emissiveIntensity: 0.35, metalness: 0.1, roughness: 0.4 });
      const lampMat = new THREE.MeshStandardMaterial({ color: 0x3a5a3a, emissive: 0x22c55e, emissiveIntensity: 0.6 });
      addBox(group, [0.9, 1.5, 0.45], [2.05, 0.95, HOUSING_Z + 0.85], panelMat);
      addBox(group, [0.62, 0.42, 0.04], [2.05, 1.3, HOUSING_Z + 1.09], screenMat, { castShadow: false });
      const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.13, 16, 12), lampMat);
      lamp.position.set(2.05, 1.85, HOUSING_Z + 0.85); group.add(lamp);
      parts.screenMat = screenMat; parts.lampMat = lampMat;
      for (let k = 0; k < 10; k++) parts.sparks.push(fxSprite(group, sparkTex, [1.75 + 0.07 * k, 0.75, HOUSING_Z + 1.12], 0.45));
      parts.motorGlow = fxSprite(group, sparkTex, [2.05, 1.3, HOUSING_Z + 1.2], 2.4);
      parts.motorGlowBack = fxSprite(group, sparkTex, [0, PASS_LINE + 0.2, -4.2], 3.2);
      defectParts.push(parts);
      addBox(group, [1.95, 0.25, 1.45], [0, PASS_LINE + 1.25, -5.0], materials.motorCap);
      addBox(group, [2.0, 0.5, 1.5], [0, 0.25, -5.0], materials.base);

      // 조작측 바닥 안전 구역 표시 (롤을 가리지 않도록 펜스 대신 바닥 라인)
      addBox(group, [4.8, 0.02, 0.14], [0, 0.01, 3.05], materials.yellow, { castShadow: false });

      // 상태 표시등
      const indicatorMat = new THREE.MeshStandardMaterial({ color: STATUS_COLOR.pending, emissive: STATUS_COLOR.pending, emissiveIntensity: 0.8 });
      // 조작측 하부 빔 앞면의 LED 상태 바
      const indicator = new THREE.Mesh(new THREE.BoxGeometry(3.4, 0.16, 0.06), indicatorMat);
      indicator.position.set(0, 0.58, HOUSING_Z + 0.42);
      group.add(indicator);
      indicatorMats.push(indicatorMat);

      // 선택 표시: 바닥 링 + 외곽선 박스
      const haloMat = new THREE.MeshStandardMaterial({ color: 0x2a7fd4, emissive: 0x2a7fd4, emissiveIntensity: 0.5, transparent: true, opacity: 0.2, side: THREE.DoubleSide });
      const halo = new THREE.Mesh(new THREE.RingGeometry(3.3, 3.55, 72), haloMat);
      halo.rotation.x = -Math.PI / 2;
      halo.position.set(0, 0.03, -0.3);
      group.add(halo);
      highlightMats.push(haloMat);

      const frameH = TOP_Y + 0.1;
      const selection = new THREE.LineSegments(
        new THREE.EdgesGeometry(new THREE.BoxGeometry(5.5, frameH, 6.4)),
        new THREE.LineBasicMaterial({ color: 0x1677d2, transparent: true, opacity: 0.95 })
      );
      selection.position.set(0, frameH / 2, -0.3);
      selection.visible = false;
      group.add(selection);
      selectionFrames.push(selection);

      nameplates.push(makeNameplate(i, group));
      nameplates[i](false, STATUS_COLOR.pending, STATUS_SHORT.pending);

      const hit = new THREE.Mesh(new THREE.BoxGeometry(5.6, frameH + 1, 7.6), new THREE.MeshBasicMaterial({ visible: false }));
      hit.position.set(0, (frameH + 1) / 2, -1.0);
      hit.userData.standIndex = i;
      group.add(hit);
      clickable.push(hit);

      factory.add(group);
      standsGroup.push(group);
    }

    // 진행 방향 화살표 (스탠드 사이 레일 위, 블루)
    const flowMat = new THREE.MeshStandardMaterial({ color: 0x2a7fd4, emissive: 0x1b5fa3, emissiveIntensity: 0.5, transparent: true, opacity: 0.85, side: THREE.DoubleSide });
    const arrowShape = new THREE.Shape();
    arrowShape.moveTo(-0.34, -0.5); arrowShape.lineTo(-0.1, -0.5); arrowShape.lineTo(0.36, 0);
    arrowShape.lineTo(-0.1, 0.5); arrowShape.lineTo(-0.34, 0.5); arrowShape.lineTo(0.1, 0); arrowShape.closePath();
    const arrowGeometry = new THREE.ShapeGeometry(arrowShape);
    const flowMarks = segments.map(([x0, x1], seg) => {
      const length = x1 - x0;
      const marks = Array.from({ length: 2 }, () => {
        const mesh = new THREE.Mesh(arrowGeometry, flowMat);
        mesh.rotation.x = -Math.PI / 2;
        mesh.position.set(x0, PASS_LINE + 0.04, 0);
        mesh.scale.set(0.7, 0.7, 0.7);
        mesh.renderOrder = 5;
        factory.add(mesh);
        return mesh;
      });
      return { x0, length, marks, phase: 0, seg };
    });

    // 카메라 시점 꾸미기: 어두운 공장 바닥·뒷벽, 화면용 표시(이름표·화살표·선택 테두리)는 숨김 — 실제 카메라처럼
    if (isCam) {
      materials.pad.color.setHex(0x3b4653);
      materials.padEdge.color.setHex(0x2a333d);
      const wallMat = metal(0x253241, 0.2, 0.85);
      addBox(factory, [70, 14, 0.4], [0, 7, -9.5], wallMat, { castShadow: false });
      for (let x = -30; x <= 30; x += 6) addBox(factory, [0.5, 14, 0.6], [x, 7, -9.1], metal(0x1b2531, 0.4, 0.6), { castShadow: false });
      addBox(factory, [70, 0.3, 0.7], [0, 9.5, -9.0], materials.yellow, { castShadow: false });
      const lampMat = new THREE.MeshBasicMaterial({ color: 0xfff3d6 });
      for (let x = -28; x <= 28; x += 7) addBox(factory, [2.2, 0.12, 0.5], [x, 12.5, -6], lampMat, { castShadow: false });
      scene.traverse(o => { if (o.isSprite && !o.userData.fx) o.visible = false; });
      flowMarks.forEach(z => z.marks.forEach(m => { m.userData.hidden = true; m.visible = false; }));
      highlightMats.forEach(m => { m.opacity = 0; });
    }

    const ray = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    const state = { hovered: -1 };

    const pick = (ev) => {
      const rect = renderer.domElement.getBoundingClientRect();
      pointer.set(((ev.clientX - rect.left) / rect.width) * 2 - 1, -((ev.clientY - rect.top) / rect.height) * 2 + 1);
      ray.setFromCamera(pointer, camera);
      const intersections = ray.intersectObjects(clickable, false);
      return intersections.length ? intersections[0].object.userData.standIndex : -1;
    };

    const pointerLeave = () => {
      state.hovered = -1;
      setHover(null);
      renderer.domElement.style.cursor = 'default';
    };

    const pointerMove = (ev) => {
      if (ev.pointerType === 'touch') { state.hovered = -1; setHover(null); return; }
      const index = pick(ev);
      if (index !== state.hovered) {
        state.hovered = index;
        setHover(index < 0 ? null : index);
        if (index >= 0) api.current.select?.(index);
      }
      if (index >= 0) {
        const rect = renderer.domElement.getBoundingClientRect();
        setTooltip({ x: ev.clientX - rect.left, y: ev.clientY - rect.top });
      }
      renderer.domElement.style.cursor = index >= 0 ? 'pointer' : view.zoom > 1 ? 'grab' : 'default';
    };

    const drag = { active: false, moved: false, x: 0, y: 0, id: null };
    const pointerDown = (ev) => {
      if (ev.button !== undefined && ev.button !== 0) return;
      drag.active = true; drag.moved = false; drag.x = ev.clientX; drag.y = ev.clientY; drag.id = ev.pointerId;
    };
    const pointerDrag = (ev) => {
      if (!drag.active || ev.pointerId !== drag.id) return false;
      const dx = ev.clientX - drag.x;
      const dy = ev.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 5) return false;
      if (view.zoom <= 1) return false; // 확대하지 않았을 때는 이동하지 않음
      if (!drag.moved) { drag.moved = true; try { renderer.domElement.setPointerCapture(ev.pointerId); } catch { /* 무시 */ } }
      const rect = renderer.domElement.getBoundingClientRect();
      view.panX -= dx * ((camera.right - camera.left) / rect.width);
      view.panY += dy * ((camera.top - camera.bottom) / rect.height);
      drag.x = ev.clientX; drag.y = ev.clientY;
      applyView();
      renderer.domElement.style.cursor = 'grabbing';
      return true;
    };
    const pointerUp = (ev) => {
      if (ev.pointerId !== drag.id) return;
      drag.active = false;
      try { renderer.domElement.releasePointerCapture(ev.pointerId); } catch { /* 무시 */ }
    };
    const wheel = (ev) => {
      if (!ev.ctrlKey && !ev.metaKey) return; // 일반 휠은 페이지 스크롤
      ev.preventDefault();
      zoomTo(view.zoom * (ev.deltaY < 0 ? 1.12 : 1 / 1.12));
    };

    const click = (ev) => {
      if (drag.moved) { drag.moved = false; return; }
      const index = pick(ev);
      if (index >= 0) { api.current.select?.(index); api.current.open?.(index); }
    };

    const moveHandler = (ev) => { if (pointerDrag(ev)) return; pointerMove(ev); };
    if (!isCam) {
    renderer.domElement.addEventListener('pointerdown', pointerDown);
    renderer.domElement.addEventListener('pointerup', pointerUp);
    renderer.domElement.addEventListener('wheel', wheel, { passive: false });
    renderer.domElement.addEventListener('pointermove', moveHandler);
    renderer.domElement.addEventListener('pointerleave', pointerLeave);
    renderer.domElement.addEventListener('click', click);
    renderer.domElement.addEventListener('pointercancel', pointerLeave);
    renderer.domElement.addEventListener('pointercancel', pointerUp);
    window.addEventListener('blur', pointerLeave);
    window.addEventListener('scroll', pointerLeave, true);
    }

    const resize = () => {
      pointerLeave();
      const width = Math.max(host.clientWidth, 300);
      const height = Math.max(host.clientHeight, 250);
      renderer.setSize(width, height, true);
      setView(width / height);
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(host);

    let frameId;
    let active = true;
    let previousFrame = performance.now();
    const surface = [0, 0, 0, 0, 0]; // 스탠드별 현재 롤 표면 속도 (부드럽게 가감속)
    let lastStateKey = '';
    let lastRender = 0;
    const PULSE_INTERVAL = 1000 / 20;   // 정지 중 경보 깜빡임만 있을 때는 초당 20번이면 충분

    const animate = (now = performance.now()) => {
      if (!active) return;
      if (isCam && document.hidden) { frameId = requestAnimationFrame(animate); return; }
      const current = api.current.stands || [];
      const t = now * 0.006;
      const dt = Math.max(0, Math.min(0.05, (now - previousFrame) / 1000));
      previousFrame = now;
      // 다른 탭·백그라운드: 브라우저가 requestAnimationFrame 자체를 멈추므로 따로 처리하지 않는다
      const moving = api.current.running && api.current.connected && !document.hidden;
      const play = Math.max(0.25, Math.min(8, Number(api.current.playSpeed) || 1));

      // 1) 스탠드별 목표 속도: 서버 speed 값이 있으면 사용, 없으면 재생 배속 × 탠덤 비율
      for (let i = 0; i < 5; i++) {
        const raw = Number(current[i]?.speed);
        const fromData = Number.isFinite(raw) && raw > 0 ? Math.min(raw, 25) * 0.12 : null;
        const el = defectParts[i].sm.electrical;
        const jitter = 1 + 0.35 * el * Math.sin(now * 0.03 + i);          // 전기 이상: 회전 속도 흔들림
        const target = moving ? (fromData ?? BASE_SURFACE_SPEED * SPEED_RATIO[i] * Math.sqrt(play)) * jitter : 0;
        surface[i] += (target - surface[i]) * Math.min(1, dt * 3);
        if (Math.abs(surface[i]) < 0.0005) surface[i] = 0;

        // 판이 +x 로 진행: 상부 작업롤 반시계(+), 하부 작업롤 시계(-), 보강롤은 맞닿은 작업롤과 반대
        const v = surface[i];
        const dirs = [-1, 1, -1, 1];
        rollSets[i].forEach((roll, j) => {
          roll.pivot.rotation.z = (roll.pivot.rotation.z + dirs[j] * (v / roll.radius) * dt) % (Math.PI * 2);
        });
      }

      // 2) 구간별 스트립·레일 롤러 속도: 입측은 S1 보다 느리게, 스탠드 사이는 앞 스탠드 출측 속도
      const segSpeed = segments.map((_, seg) => (seg === 0 ? surface[0] * 0.85 : surface[Math.min(seg - 1, 4)]));
      standStripTextures.forEach((texture, i) => {
        texture.offset.x = (texture.offset.x - (surface[i] * dt) / 2.6) % 1;
      });
      stripTextures.forEach((texture, seg) => {
        texture.offset.x = (texture.offset.x - (segSpeed[seg] * dt) / 2.6) % 1;
      });
      tableRollers.forEach(({ pivot, seg }) => {
        pivot.rotation.z = (pivot.rotation.z - (segSpeed[seg] / 0.2) * dt) % (Math.PI * 2);
      });
      flowMarks.forEach((zone) => {
        const v = segSpeed[zone.seg];
        zone.phase = (zone.phase + v * dt) % zone.length;
        zone.marks.forEach((mark, j) => {
          const local = (zone.phase + (j + 0.5) * zone.length / zone.marks.length) % zone.length;
          mark.position.x = zone.x0 + local;
          mark.visible = !mark.userData.hidden && v > 0.01 && local > 0.4 && local < zone.length - 0.4;
        });
      });

      // 3) 코일: 페이오프는 풀리고 리코일러는 감긴다 (윗면이 +x 방향으로 움직이도록 회전)
      coils[0].spin.rotation.z -= (segSpeed[0] / coils[0].radius) * dt;
      coils[1].spin.rotation.z -= (segSpeed[segSpeed.length - 1] / coils[1].radius) * dt;

      // 3-1) 불량 외관 — 강도는 부드럽게 바뀌고, 멈춰 있으면 깜빡임·스파크·진동·물결도 멈춘다
      const fx = api.current.defects || {};
      const pulseT = moving ? now : 0;
      let defectActive = false;
      let fxChanging = false;
      defectParts.forEach((parts, i) => {
        const want = fx[`S${i + 1}`] || {};
        DEFECT_DOMAINS.forEach(d => {
          const target = Math.max(0, Math.min(1, Number(want[d]) || 0));
          if (parts.sm[d] !== target) fxChanging = true;
          // 재생 중엔 부드럽게 바뀌고, 멈춰 있으면 바로 바뀐다 (멈춘 설비 화면이 움직이면 CV가 가동으로 오판)
          parts.sm[d] = moving ? parts.sm[d] + (target - parts.sm[d]) * Math.min(1, dt * 5) : target;
          if (Math.abs(parts.sm[d] - target) < 0.002) parts.sm[d] = target;
        });
        const { workroll: wr, bearing: br, electrical: el } = parts.sm;
        if (wr + br + el + parts.sm.reduction > 0.01) defectActive = true;
        const pulse = 0.5 + 0.5 * Math.sin(pulseT * 0.012 + i);
        // 작업롤: 크롬 → 녹슨 색 + 붉은 발광, 손상 자국
        parts.wrMat.color.setHex(0xe9eef3).lerp(C_RUST, wr);
        parts.wrMat.metalness = 1.0 - 0.6 * wr; parts.wrMat.roughness = 0.14 + 0.5 * wr;
        parts.wrMat.emissive.setHex(0xff2200); parts.wrMat.emissiveIntensity = wr * (0.25 + 0.35 * pulse);
        parts.spots.forEach(sp => { sp.visible = wr > 0.05; });
        // 베어링: 초크 과열(주황 발광) + 열기 + 진동
        parts.chockMat.color.setHex(0x4b5866).lerp(C_HOT, br);
        parts.chockMat.emissive.setHex(0xff4a00); parts.chockMat.emissiveIntensity = br * (1.0 + 0.8 * pulse);
        parts.heat.forEach((sp, k) => {
          sp.visible = br > 0.05;
          sp.material.opacity = br * (0.55 + 0.35 * Math.sin(pulseT * 0.009 + k));
          const sc = 1.4 + 0.5 * br + 0.15 * Math.sin(pulseT * 0.007 + k);
          sp.scale.set(sc, sc, 1);
        });
        const shake = moving ? 0.045 * br : 0;
        standsGroup[i].position.x = STAND_X[i] + shake * Math.sin(now * 0.19 + i);
        standsGroup[i].position.y = shake * 0.6 * Math.sin(now * 0.23 + i * 2);
        // 전기: 모터 발광 깜빡임 + 스파크
        const blink = moving ? (Math.sin(now * 0.035 + i) > 0 ? 1 : 0.25) : 0.6;
        parts.motorMat.emissive.setHex(0x3cc8ff); parts.motorMat.emissiveIntensity = el * 1.6 * blink;
        for (const g of [parts.motorGlow, parts.motorGlowBack]) { g.visible = el > 0.05; g.material.opacity = el * 0.6 * blink; }
        // 제어반: 평소 초록 등 + 푸른 화면 → 전기 이상이면 붉은 경고등 깜빡임 + 화면 붉게
        parts.lampMat.emissive.setHex(el > 0.05 ? 0xff2a2a : 0x22c55e);
        parts.lampMat.emissiveIntensity = el > 0.05 ? 2.4 * blink : 0.6;
        parts.screenMat.emissive.setHex(el > 0.05 ? 0xff3b30 : 0x1aa0d8);
        parts.screenMat.emissiveIntensity = el > 0.05 ? 0.6 + 1.0 * blink * el : 0.35;
        parts.sparks.forEach((sp, k) => {
          const on = el > 0.05 && moving && Math.random() < 0.25 + 0.5 * el;
          sp.visible = on;
          if (on) {
            sp.material.opacity = 0.6 + 0.4 * Math.random();
            sp.position.y = 0.45 + Math.random() * 0.75;
            sp.position.x = 1.7 + 0.07 * k + (Math.random() - 0.5) * 0.25;
            const sc = 0.25 + Math.random() * 0.55; sp.scale.set(sc, sc, 1);
          }
        });
      });
      // 압하: 코일 단위 → 각 스탠드 출측 구간의 판이 물결친다 (구간 0은 페이오프 → S1 입측)
      stripMeshes.forEach((seg, k) => {
        const red = k === 0 ? 0 : defectParts[k - 1].sm.reduction;
        seg.wave.visible = red > 0.02;
        seg.strip.visible = !seg.wave.visible;
        if (!seg.wave.visible) return;
        if (moving) seg.phase += segSpeed[k] * dt * 2.2;
        const pos = seg.wave.geometry.attributes.position;
        for (let v = 0; v < pos.count; v++) {
          const lx = seg.base[v * 3];                       // 판 길이 방향 (-length/2 ~ +length/2)
          const along = lx + seg.length / 2;                // 스탠드 출구에서 떨어진 거리
          const env = Math.min(1, along / 1.2);
          pos.array[v * 3 + 2] = 0.17 * red * env * Math.sin(along * 3.1 - seg.phase);
        }
        pos.needsUpdate = true;
      });
      // 불량 효과가 움직이는 중(재생 중)이거나 나타나고 사라지는 중일 때만 다시 그린다
      if ((defectActive && moving) || fxChanging) dirty = true;

      // 4) 상태 표시 — 상태·선택·호버·연결이 바뀌었을 때만 다시 칠하고 그림자도 그때만 갱신
      const connectedNow = Boolean(api.current.connected);
      const stateKey = `${connectedNow}|${api.current.selected}|${api.current.hovered}|${current.map(x => x?.status).join(',')}`;
      const stateChanged = stateKey !== lastStateKey;
      if (stateChanged) { lastStateKey = stateKey; dirty = true; renderer.shadowMap.needsUpdate = true; }
      let pulsing = false;
      standsGroup.forEach((group, i) => {
        const stand = current[i];
        if (!stand) return;
        const statusColor = !api.current.connected ? STATUS_COLOR.pending : STATUS_COLOR[stand.status] || STATUS_COLOR.pending;
        const chosen = api.current.selected === stand.id;
        const hovered = api.current.hovered === i;
        const emphasized = chosen || hovered;
        indicatorMats[i].color.setHex(statusColor);
        indicatorMats[i].emissive.setHex(statusColor);
        const warn = stand.status === 'warning' && connectedNow;
        if (warn) pulsing = true;
        indicatorMats[i].emissiveIntensity = warn ? 0.9 + 0.6 * Math.sin(t) : 0.6;
        highlightMats[i].color.setHex(emphasized ? 0x1677d2 : statusColor);
        highlightMats[i].emissive.setHex(emphasized ? 0x1677d2 : statusColor);
        highlightMats[i].emissiveIntensity = chosen ? 1.1 : hovered ? 0.9 : stand.status === 'warning' ? 0.7 : 0.25;
        highlightMats[i].opacity = isCam ? 0 : chosen ? 0.6 : hovered ? 0.45 : 0.22;
        selectionFrames[i].visible = emphasized && !isCam;
        nameplates[i](emphasized, statusColor, !api.current.connected ? STATUS_SHORT.pending : STATUS_SHORT[stand.status] || STATUS_SHORT.pending);
      });

      // 5) 그릴 필요가 있을 때만 그린다
      //    - 롤·스트립이 움직이는 중: 매 프레임
      //    - 정지 + 경보 깜빡임만: 초당 20번
      //    - 아무 변화 없음: 그리지 않음 (예전에는 정지 화면도 초당 60번 그렸다)
      const animating = surface.some(v => v !== 0);
      let switched = false;
      if (isCam) {
        switched = placeCamera();
        // 카메라는 영상처럼 계속 나와야 CV가 분석할 수 있다: 움직이면 초당 30번, 멈춰 있으면 15번
        const gap = animating || defectActive ? 1000 / 30 : 1000 / 15;
        if (switched || now - lastRender >= gap) {
          renderer.render(scene, camera);
          lastRender = now;
          dirty = false;
          api.current.onFrame?.(renderer.domElement, { stand: `S${camIndex + 1}`, switched, now });
        }
      } else {
        const due = animating || dirty || (pulsing && now - lastRender >= PULSE_INTERVAL);
        if (due) {
          renderer.render(scene, camera);
          lastRender = now;
          dirty = false;
        }
      }
      frameId = requestAnimationFrame(animate);
    };
    animate();

    return () => {
      active = false;
      cancelAnimationFrame(frameId);
      observer.disconnect();
      renderer.domElement.removeEventListener('pointermove', moveHandler);
      renderer.domElement.removeEventListener('pointerdown', pointerDown);
      renderer.domElement.removeEventListener('pointerup', pointerUp);
      renderer.domElement.removeEventListener('wheel', wheel);
      renderer.domElement.removeEventListener('pointerleave', pointerLeave);
      renderer.domElement.removeEventListener('click', click);
      renderer.domElement.removeEventListener('pointercancel', pointerLeave);
      renderer.domElement.removeEventListener('pointercancel', pointerUp);
      window.removeEventListener('blur', pointerLeave);
      window.removeEventListener('scroll', pointerLeave, true);
      const disposedGeometries = new Set();
      const disposedMaterials = new Set();
      const disposedTextures = new Set();
      scene.traverse((object) => {
        if (object.geometry && !disposedGeometries.has(object.geometry)) {
          disposedGeometries.add(object.geometry);
          object.geometry.dispose();
        }
        if (object.material) {
          const list = Array.isArray(object.material) ? object.material : [object.material];
          list.forEach((material) => {
            if (material.map && !disposedTextures.has(material.map)) {
              disposedTextures.add(material.map);
              material.map.dispose();
            }
            if (!disposedMaterials.has(material)) {
              disposedMaterials.add(material);
              material.dispose();
            }
          });
        }
      });
      envTarget.dispose();
      renderer.dispose();
      if (host.contains(renderer.domElement)) host.removeChild(renderer.domElement);
    };
  }, []);

  api.current.variant = variant;
  api.current.cameraStand = cameraStand;
  api.current.defects = defects;
  api.current.onFrame = onFrame;
  api.current.stands = stands;
  api.current.running = running;
  api.current.connected = connected;
  api.current.playSpeed = playSpeed;
  api.current.selected = selected;
  api.current.hovered = hover;
  api.current.onZoom = setZoom;
  api.current.open = (index) => {
    const id = stands[index]?.id;
    if (id) onOpen?.(id);
  };
  api.current.select = (index) => {
    const id = stands[index]?.id;
    if (id && id !== selected) onSelect?.(id);
  };

  const item = hover === null ? null : stands[hover];

  useLayoutEffect(() => {
    const element = popover.current;
    const stage = mount.current?.parentElement;
    if (!element || !stage) return;
    const pad = 8;
    const gap = 12;
    const width = stage.clientWidth;
    const height = stage.clientHeight;
    const popupWidth = element.offsetWidth;
    const popupHeight = element.offsetHeight;
    const clamp = (value, max) => Math.max(pad, Math.min(value, Math.max(pad, max)));
    const above = tooltip.y - popupHeight - gap;
    const below = tooltip.y + gap;
    const y = above >= pad ? above : below + popupHeight <= height - pad ? below : (above > height - below - popupHeight ? above : below);
    element.style.left = `${clamp(tooltip.x - popupWidth / 2, width - popupWidth - pad)}px`;
    element.style.top = `${clamp(y, height - popupHeight - pad)}px`;
    element.style.visibility = 'visible';
  });

  if (variant === 'camera') {
    return <div className="mill-cam-canvas" ref={mount} role="img" aria-label={`${cameraStand} 스탠드 카메라 (3D 디지털 트윈 시점)`}>
      {error && <div className="mill-3d-error">3D 그래픽을 사용할 수 없습니다. 브라우저의 WebGL 설정을 확인해 주세요.</div>}
    </div>;
  }

  return (
    <section className="mill-3d-panel" aria-label="5개 스탠드 3D 모니터링">
      <div className="mill-3d-toolbar">
        <div className="mill-3d-heading">
          <span className="mill-3d-cube" aria-hidden="true">◇</span>
          <div>
            <span className="eyebrow">INTERACTIVE DIGITAL TWIN</span>
            <h2>5-Stand 냉간압연 3D 설비</h2>
          </div>
          <span className="mill-3d-badge">DATA REPLAY</span>
        </div>
        <span className="mill-3d-hint"><b className={!connected ? 'waiting' : running ? 'live' : 'paused'}>{!connected ? '● 수신 대기' : running ? '● 데이터 재생 중' : '● 재생 정지'}</b></span>
      </div>

      <div className="mill-3d-stage">
        <div className="mill-3d-canvas" ref={mount} role="img" aria-label="5개 스탠드 냉간압연 설비 3D 모델. 스탠드를 누르면 상세 정보가 열립니다." style={{ touchAction: zoom > 1 ? 'none' : 'pan-y' }} />
        {!error && (
          <div className="mill-3d-zoom" role="group" aria-label="3D 화면 확대">
            <button type="button" onClick={() => api.current.view?.zoomIn()} disabled={zoom >= 3.49} aria-label="확대" title="확대 (Ctrl + 휠)"><Plus size={16} /></button>
            <span aria-live="polite">{Math.round(zoom * 100)}%</span>
            <button type="button" onClick={() => api.current.view?.zoomOut()} disabled={zoom <= 0.71} aria-label="축소" title="축소"><Minus size={16} /></button>
            <button type="button" onClick={() => api.current.view?.reset()} disabled={Math.abs(zoom - 1) < 0.01} aria-label="화면 맞춤" title="화면 맞춤"><Maximize2 size={14} /></button>
          </div>
        )}
        {!error && <span className="mill-3d-tip">{zoom > 1 ? '드래그로 이동 · ' : ''}스탠드를 누르면 상세 정보</span>}
        {error && (
          <div className="mill-3d-error">
            3D 그래픽을 사용할 수 없습니다. 브라우저의 WebGL 설정을 확인해 주세요.
            <div className="mill-fallback-stands">{stands.map(stand => <button type="button" key={stand.id} onClick={() => onSelect?.(stand.id)} aria-pressed={selected === stand.id}>{stand.id}</button>)}</div>
          </div>
        )}
        {item && !error && (
          <div ref={popover} className="mill-3d-popover" style={{ transform: 'none', boxSizing: 'border-box', maxWidth: 'calc(100% - 16px)', maxHeight: 'calc(100% - 16px)', overflow: 'hidden', padding: 10, gap: 5, visibility: 'hidden', pointerEvents: 'none' }}>
            <strong>{item.id} · {item.roll || '롤 ID 미확정'}</strong>
            <span className={`status ${item.status}`}>{!connected ? '미수신' : item.test_active ? '[TEST] 모의 이상' : STATUS_NAME[item.status]}</span>
            <div>압연 속도 <b>{item.speed == null ? (running && connected ? `재생 ${playSpeed}배속` : '미제공') : item.speed}</b></div>
            <div>이상 확률 <b>{item.prob == null ? '미제공' : `${(item.prob * 100).toFixed(2)}%`}</b></div>
            <div>예측 RUL <b>{item.rul == null ? '미제공' : `${item.rul} 코일`}</b></div>
          </div>
        )}
      </div>

      <div className="mill-3d-legend">
        <span><i className="normal" />라벨 정상</span>
        <span><i className="pending" />수신 대기</span>
        <span><i className="warning" />라벨 이상</span>
        <strong>선택된 스탠드: {selected || '없음'}</strong>
      </div>
    </section>
  );
}

// 부모(대시보드)가 매초 다시 그려져도 props가 같으면 이 컴포넌트는 건너뛴다
export default React.memo(StandScene3D);
