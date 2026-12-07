/*
 * 5-Stand 냉간압연 3D 디지털 트윈 (three.js)
 *
 * [구조]
 *   - 장면(조명·공장 건물·코일·스탠드 5개·스트립)은 처음 한 번만 만든다 (useEffect, 의존성 [])
 *   - 이후 바뀌는 값(스탠드 상태·선택·재생 여부)은 api ref로 애니메이션 루프에 넘겨,
 *     React 렌더 때마다 장면을 새로 만들지 않는다
 *   - 마우스를 올리면 Raycaster로 어느 스탠드인지 찾아 선택·말풍선 표시
 *
 * [성능 최적화]
 *   - 바뀐 것이 없으면 GPU 렌더를 건너뛴다 (선택·상태·크기 변경, 롤 회전, 경고 깜빡임이 있을 때만 그림)
 *   - 화면 밖으로 스크롤되면(IntersectionObserver) 애니메이션 루프를 멈춘다
 *   - 모양이 같은 부품(볼트·롤 띠)은 geometry를 공유해 GPU 메모리를 줄인다
 *   - React.memo: 부모가 1초마다 다시 그려져도 props가 같으면 이 컴포넌트는 건너뛴다
 *
 * 형상·움직임은 모니터링 화면용 시각 표현이며, 실제 치수나 RPM을 재현한 공학 모델이 아니다.
 */
import React, { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import * as THREE from 'three';

const STATUS_NAME = { normal: '라벨 정상', pending: '수신 대기', warning: '라벨 이상' };
const STATUS_COLOR = { normal: 0x43dfc5, pending: 0xf4bf65, warning: 0xff687d };   // 청록 / 노랑 / 빨강
const ROLL_DIRECTIONS = [0.58, -1, 1, -0.58];   // 위 받침롤·위 작업롤·아래 작업롤·아래 받침롤의 회전 방향·비율

function StandScene3D({ stands = [], selected, onSelect, running = false, connected = false }) {
  const mount = useRef(null);
  const api = useRef({});          // 애니메이션 루프가 읽는 최신 props (렌더마다 갱신)
  const popover = useRef(null);
  const [hover, setHover] = useState(null);
  const [tooltip, setTooltip] = useState({ x: 0, y: 0 });
  const [error, setError] = useState(false);

  useEffect(() => {
    const host = mount.current;
    if (!host) return undefined;

    let renderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    } catch {
      setError(true);
      return undefined;
    }

    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.7));   // 고해상도 화면에서도 1.7배까지만 (GPU 부하 제한)
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.24;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.setClearColor(0x000000, 0);
    host.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    // STEELTRUST_INDUSTRIAL_UI_V2: preserve transparent renderer and existing factory geometry.
    scene.background = null;
    scene.fog = new THREE.Fog(0x0b1d2b, 48, 94);

    // 원근감 없는 정사영 카메라: 스탠드 5개가 같은 크기로 보여 비교하기 쉽다
    const camera = new THREE.OrthographicCamera(-43, 43, 18.5, -18.5, 0.1, 180);
    // Frame the rolling line itself (pay-off reel → S1~S5 → recoiler, incl. nameplates),
    // not the whole hall. The frustum is fitted to this box for any stage aspect ratio.
    const FIT_BOX = new THREE.Box3(new THREE.Vector3(-20.4, -0.2, -4.9), new THREE.Vector3(20.4, 7.7, 3.4));
    const FIT_PADDING = 1.07; // 1.0 = touching the stage edges
    const fitCorners = [];
    for (const x of [FIT_BOX.min.x, FIT_BOX.max.x]) for (const y of [FIT_BOX.min.y, FIT_BOX.max.y]) for (const z of [FIT_BOX.min.z, FIT_BOX.max.z]) fitCorners.push(new THREE.Vector3(x, y, z));
    // 화면 비율이 바뀌어도 압연 라인 전체(FIT_BOX)가 꽉 차게 보이도록 카메라 범위를 다시 맞춘다
    const setView = (aspect = 2.2) => {
      camera.position.set(6.5, 13.5, 49);
      camera.lookAt(0, 3.1, 0);
      camera.updateMatrixWorld(true);
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      fitCorners.forEach((corner) => {
        const p = corner.clone().applyMatrix4(camera.matrixWorldInverse);
        minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
        minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
      });
      const safeAspect = Math.max(aspect, 0.5);
      let width = (maxX - minX) * FIT_PADDING;
      let height = (maxY - minY) * FIT_PADDING;
      if (width / height < safeAspect) width = height * safeAspect;
      else height = width / safeAspect;
      const cx = (minX + maxX) / 2;
      const cy = (minY + maxY) / 2;
      camera.left = cx - width / 2;
      camera.right = cx + width / 2;
      camera.top = cy + height / 2;
      camera.bottom = cy - height / 2;
      camera.updateProjectionMatrix();
    };
    setView();

    // 조명: 전체 밝기(Ambient·Hemisphere) + 그림자를 만드는 주광(key) + 윤곽광(rim) + 보조 점광원
    scene.add(new THREE.AmbientLight(0x9abbd0, 0.95));
    const hemi = new THREE.HemisphereLight(0xb9e5ff, 0x172332, 1.45);
    hemi.position.set(0, 22, 0);
    scene.add(hemi);

    const key = new THREE.DirectionalLight(0xf3fbff, 3.15);
    key.position.set(-14, 21, 19);
    key.castShadow = true;
    key.shadow.mapSize.set(1536, 1536);
    key.shadow.camera.left = -28;
    key.shadow.camera.right = 28;
    key.shadow.camera.top = 18;
    key.shadow.camera.bottom = -18;
    key.shadow.bias = -0.0002;
    scene.add(key);

    const rim = new THREE.DirectionalLight(0x59cfff, 1.85);
    rim.position.set(5, 11, -17);
    scene.add(rim);
    const fill = new THREE.PointLight(0x7cbfe9, 1.2, 52, 2);
    fill.position.set(0, 8, 16);
    scene.add(fill);
    const leftLamp = new THREE.PointLight(0x66c8ee, 0.9, 28, 2);
    leftLamp.position.set(-17, 8, 2);
    scene.add(leftLamp);
    const rightLamp = new THREE.PointLight(0x42d9c6, 0.85, 28, 2);
    rightLamp.position.set(17, 8, -1);
    scene.add(rightLamp);

    // 금속 재질 생성 도우미 (clearcoat로 코팅된 금속 느낌)
    const physical = (color, metalness = 0.72, roughness = 0.3, extra = {}) => new THREE.MeshPhysicalMaterial({
      color,
      metalness,
      roughness,
      clearcoat: 0.72,
      clearcoatRoughness: 0.22,
      ...extra,
    });

    const materials = {
      frame: physical(0x326d9e, 0.58, 0.32),
      frameLight: physical(0x649cce, 0.65, 0.27),
      edge: physical(0xc0d4e5, 0.78, 0.24),
      roller: physical(0xe0edf5, 0.78, 0.19),
      rollerDark: physical(0x8babbc, 0.77, 0.24),
      bearing: physical(0x3c566b, 0.68, 0.34),
      motor: physical(0x29465d, 0.62, 0.36),
      motorCap: physical(0x91a9b8, 0.84, 0.24),
      yellow: physical(0xe7a934, 0.48, 0.38),
      glass: new THREE.MeshPhysicalMaterial({ color: 0x6eb8d4, metalness: 0.12, roughness: 0.12, transparent: true, opacity: 0.09, side: THREE.DoubleSide }),
      wall: new THREE.MeshStandardMaterial({ color: 0x13283d, metalness: 0.35, roughness: 0.8 }),
      floor: new THREE.MeshStandardMaterial({ color: 0x203a50, metalness: 0.35, roughness: 0.68 }),
      strip: physical(0xb9d0dc, 0.92, 0.19),
      coil: physical(0xc7d5df, 0.94, 0.2),
      dark: physical(0x182a39, 0.55, 0.4),
    };

    // ---- 부품 생성 도우미 ----
    // 같은 크기·모양의 geometry는 한 번만 만들어 공유한다 (볼트 40개 → 1개, 롤 띠 60개 → 2개 등)
    const geometryCache = new Map();
    const sharedGeometry = (key, create) => {
      if (!geometryCache.has(key)) geometryCache.set(key, create());
      return geometryCache.get(key);
    };

    const addBox = (parent, size, position, material, options = {}) => {
      const mesh = new THREE.Mesh(sharedGeometry(`box:${size.join(',')}`, () => new THREE.BoxGeometry(...size)), material);
      mesh.position.set(...position);
      if (options.rotation) mesh.rotation.set(...options.rotation);
      mesh.castShadow = options.castShadow !== false;
      mesh.receiveShadow = options.receiveShadow !== false;
      parent.add(mesh);
      return mesh;
    };

    const addCylinderZ = (parent, radius, length, position, material, segments = 48) => {
      const mesh = new THREE.Mesh(sharedGeometry(`cyl:${radius},${length},${segments}`, () => new THREE.CylinderGeometry(radius, radius, length, segments)), material);
      mesh.rotation.x = Math.PI / 2;
      mesh.position.set(...position);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      parent.add(mesh);
      return mesh;
    };

    const factory = new THREE.Group();
    scene.add(factory);

    // Industrial hall: floor, rear wall, glazing, roof beams and overhead lighting.
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(82, 46), materials.floor);
    floor.rotation.x = -Math.PI / 2;
    floor.position.set(0, -0.12, 0);
    floor.receiveShadow = true;
    factory.add(floor);

    const grid = new THREE.GridHelper(76, 38, 0x3a7187, 0x25465c);
    grid.position.y = -0.085;
    const gridMaterials = Array.isArray(grid.material) ? grid.material : [grid.material];
    gridMaterials.forEach(material => { material.transparent = true; material.opacity = 0.24; });
    factory.add(grid);

    addBox(factory, [76, 14, 0.55], [0, 7, -9], materials.wall);
    for (let x = -34; x <= 34; x += 8.5) {
      addBox(factory, [0.34, 13, 0.48], [x, 6.5, -8.55], materials.frame);
      addBox(factory, [0.28, 0.28, 0.9], [x, 12.6, -8.1], materials.edge);
    }
    for (let x = -29; x <= 29; x += 14.5) {
      addBox(factory, [11.8, 4.1, 0.08], [x, 8.15, -8.68], materials.glass, { castShadow: false, receiveShadow: false });
      addBox(factory, [0.1, 4.4, 0.12], [x - 5.9, 8.15, -8.55], materials.frameLight);
      addBox(factory, [0.1, 4.4, 0.12], [x + 5.9, 8.15, -8.55], materials.frameLight);
    }
    addBox(factory, [78, 0.48, 0.5], [0, 12.7, -6.4], materials.frameLight);
    addBox(factory, [78, 0.34, 0.5], [0, 10.3, -6.3], materials.frame);
    // 천장 보와 조명등 (조명 재질은 9개가 같으므로 하나만 만들어 공유)
    const ceilingLampMat = new THREE.MeshStandardMaterial({ color: 0xbfe9f5, emissive: 0x5d9eae, emissiveIntensity: 0.5, metalness: 0.1, roughness: 0.3 });
    for (let x = -32; x <= 32; x += 8) {
      addBox(factory, [0.3, 0.3, 13], [x, 11.9, -0.2], materials.frame);
      addBox(factory, [2.0, 0.12, 0.65], [x, 10.85, 1.2], ceilingLampMat);
    }

    const safetyYellow = new THREE.MeshStandardMaterial({ color: 0xdba12d, metalness: 0.25, roughness: 0.48 });
    addBox(factory, [40, 0.035, 0.07], [0, -0.04, 5.7], safetyYellow, { castShadow: false });
    addBox(factory, [40, 0.035, 0.07], [0, -0.04, -5.7], safetyYellow, { castShadow: false });
    for (let x = -18; x <= 18; x += 6) {
      addBox(factory, [0.06, 0.025, 1.0], [x, -0.035, 6.2], safetyYellow, { castShadow: false });
    }

    // A light transparent guard canopy frames the rolling line without obscuring the stands.
    const guard = new THREE.Group();
    factory.add(guard);
    const guardMat = new THREE.MeshPhysicalMaterial({ color: 0x5c9ab7, metalness: 0.18, roughness: 0.2, transparent: true, opacity: 0.12, side: THREE.DoubleSide });
    addBox(guard, [34.5, 0.12, 7.6], [0, 7.2, -0.3], guardMat, { castShadow: false, receiveShadow: false });
    for (const x of [-17, 17]) {
      addBox(guard, [0.16, 6.7, 0.16], [x, 3.8, -0.3], materials.frameLight);
      addBox(guard, [0.16, 6.7, 0.16], [x, 3.8, 3.2], materials.frameLight);
      addBox(guard, [0.16, 0.16, 3.7], [x, 7.1, 1.45], materials.frameLight);
    }
    addBox(guard, [34, 0.12, 0.14], [0, 7.1, 3.25], materials.frameLight);
    addBox(guard, [34, 0.12, 0.14], [0, 7.1, -3.1], materials.frameLight);

    // The steel strip and moving chevrons are visual flow cues, not a physical material simulation.
    const strip = new THREE.Mesh(new THREE.BoxGeometry(35.8, 0.095, 2.35), materials.strip);
    strip.position.set(0, 2.58, 0.15);
    strip.castShadow = false;
    strip.receiveShadow = true;
    factory.add(strip);

    const flowMat = new THREE.MeshStandardMaterial({ color: 0x79f5e3, emissive: 0x24a99e, emissiveIntensity: 0.7, transparent: true, opacity: 0.82, side: THREE.DoubleSide });
    const arrowShape = new THREE.Shape();
    arrowShape.moveTo(-0.34, -0.58);
    arrowShape.lineTo(-0.1, -0.58);
    arrowShape.lineTo(0.38, 0);
    arrowShape.lineTo(-0.1, 0.58);
    arrowShape.lineTo(-0.34, 0.58);
    arrowShape.lineTo(0.12, 0);
    arrowShape.closePath();
    const arrowGeometry = new THREE.ShapeGeometry(arrowShape);
    const stripZones = [];

    // 입측(PAY-OFF)·출측(RECOILER) 코일과 받침대, 이름표(캔버스 글자 → 텍스처)
    const addCoil = (x, label) => {
      const group = new THREE.Group();
      group.position.x = x;
      factory.add(group);
      addBox(group, [3.1, 0.42, 3.5], [0, 0.23, 0], materials.frame);
      addBox(group, [0.45, 1.15, 2.8], [-0.92, 0.86, 0], materials.frameLight);
      addBox(group, [0.45, 1.15, 2.8], [0.92, 0.86, 0], materials.frameLight);
      addBox(group, [2.7, 0.16, 0.18], [0, 1.42, 0], materials.yellow);
      const coil = new THREE.Mesh(new THREE.TorusGeometry(1.16, 0.36, 22, 88), materials.coil);
      coil.position.set(0, 1.78, 0.35);
      coil.castShadow = true;
      coil.receiveShadow = true;
      group.add(coil);
      addCylinderZ(group, 0.43, 1.12, [0, 1.78, 0.35], materials.motorCap, 40);
      addCylinderZ(group, 0.19, 1.2, [0, 1.78, 0.35], materials.dark, 32);
      addBox(group, [1.2, 0.16, 0.22], [0, 0.5, 1.35], materials.yellow);
      const canvas = document.createElement('canvas');
      canvas.width = 256; canvas.height = 72;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#10283a'; ctx.fillRect(0, 0, 256, 72);
      ctx.strokeStyle = '#4d7e91'; ctx.lineWidth = 3; ctx.strokeRect(2, 2, 252, 68);
      ctx.fillStyle = '#d8edf4'; ctx.font = 'bold 30px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(label, 128, 37);
      const texture = new THREE.CanvasTexture(canvas);
      texture.colorSpace = THREE.SRGBColorSpace;
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, depthTest: false }));
      sprite.position.set(0, 3.15, 0.3); sprite.scale.set(2.1, 0.6, 1); group.add(sprite);
    };
    addCoil(-18.2, 'PAY-OFF');
    addCoil(18.2, 'RECOILER');

    // 스탠드별로 애니메이션 루프에서 바꿀 대상들 (인덱스 = 스탠드 번호 - 1)
    const rollSets = [];         // 롤 4개(회전)
    const standsGroup = [];
    const clickable = [];        // 마우스 판정용 투명 상자
    const indicatorMats = [];    // 상단 상태 표시등
    const highlightMats = [];    // 바닥 고리(선택·상태 색)
    const nameplates = [];       // S1~S5 이름표 다시 그리기 함수
    const selectionFrames = [];  // 선택 시 보이는 외곽선

    // 롤 하나: 회전축(pivot) + 몸통 + 띠 3개 + 양끝 축. pivot.rotation.z를 돌려 회전을 표현한다
    const makeRoll = (group, y, radius, length, material) => {
      const pivot = new THREE.Group();
      pivot.position.set(0, y, 0);
      group.add(pivot);
      const body = new THREE.Mesh(sharedGeometry(`roll:${radius},${length}`, () => new THREE.CylinderGeometry(radius, radius, length, 56)), material);
      body.rotation.x = Math.PI / 2;
      body.castShadow = true;
      body.receiveShadow = true;
      pivot.add(body);
      for (const z of [-length / 2 + 0.18, 0, length / 2 - 0.18]) {
        const band = new THREE.Mesh(sharedGeometry(`band:${radius}`, () => new THREE.TorusGeometry(radius + 0.012, 0.018, 7, 56)), materials.rollerDark);
        band.position.z = z;
        pivot.add(band);
      }
      for (const dir of [-1, 1]) {
        addCylinderZ(pivot, radius * 0.38, 0.18, [0, 0, dir * (length / 2 + 0.06)], materials.edge, 32);
        addCylinderZ(pivot, radius * 0.2, 0.24, [0, 0, dir * (length / 2 + 0.18)], materials.dark, 28);
      }
      return pivot;
    };

    // 스탠드 이름표(S1~S5 + 상태 점). 선택 여부·상태 색이 바뀔 때만 캔버스를 다시 그린다 (매 프레임 X)
    const makeNameplate = (index, group) => {
      const canvas = document.createElement('canvas');
      canvas.width = 320; canvas.height = 144;
      const ctx = canvas.getContext('2d');
      const texture = new THREE.CanvasTexture(canvas);
      texture.colorSpace = THREE.SRGBColorSpace;
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, depthTest: false, depthWrite: false }));
      sprite.position.set(0, 6.95, 0.35);
      sprite.scale.set(2.45, 1.1, 1);
      sprite.renderOrder = 20;
      group.add(sprite);
      let previous = '';
      return (chosen, statusColor) => {
        const key = `${chosen}-${statusColor}`;
        if (key === previous) return;
        previous = key;
        ctx.clearRect(0, 0, 320, 144);
        const round = (x, y, w, h, r) => {
          ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r);
          ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r);
          ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
        };
        round(8, 8, 304, 128, 22);
        ctx.fillStyle = chosen ? 'rgba(7,58,78,0.98)' : 'rgba(12,29,43,0.96)'; ctx.fill();
        ctx.strokeStyle = chosen ? '#38e0ec' : '#6b9ac2'; ctx.lineWidth = chosen ? 7 : 4; ctx.stroke();
        ctx.fillStyle = '#effaff'; ctx.font = 'bold 68px Inter, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(`S${index + 1}`, 145, 75);
        ctx.beginPath(); ctx.arc(270, 72, 15, 0, Math.PI * 2);
        ctx.fillStyle = `#${statusColor.toString(16).padStart(6, '0')}`; ctx.fill();
        texture.needsUpdate = true;
      };
    };

    const standXs = [-11, -5.5, 0, 5.5, 11];
    for (let i = 0; i < 5; i++) {
      const group = new THREE.Group();
      group.position.set(standXs[i], 0, 0);
      group.userData.standIndex = i;

      // Heavy mill housing, base frame, columns and cross-head.
      addBox(group, [4.65, 0.48, 5.15], [0, 0.28, 0], materials.frame);
      addBox(group, [4.15, 0.22, 4.55], [0, 0.58, 0], materials.edge);
      addBox(group, [0.72, 5.25, 4.55], [-1.78, 3.1, 0], materials.frame);
      addBox(group, [0.72, 5.25, 4.55], [1.78, 3.1, 0], materials.frame);
      addBox(group, [4.35, 0.78, 4.75], [0, 5.85, 0], materials.frameLight);
      addBox(group, [4.15, 0.22, 4.5], [0, 6.34, 0], materials.edge);
      addBox(group, [4.2, 0.3, 4.6], [0, 0.92, 0], materials.bearing);

      // Four-roll arrangement: backup roll / work roll / work roll / backup roll.
      const rollY = [4.55, 3.35, 2.08, 0.92];
      const rollR = [0.84, 0.55, 0.55, 0.84];
      const rollM = [materials.rollerDark, materials.roller, materials.roller, materials.rollerDark];
      rollSets.push(rollY.map((y, j) => makeRoll(group, y, rollR[j], 3.75, rollM[j])));

      // Bearing blocks and retainers at both roll ends.
      rollY.forEach((y, j) => {
        for (const z of [-2.0, 2.0]) {
          addBox(group, [1.0, 0.86, 0.55], [0, y, z], materials.bearing);
          addBox(group, [0.56, 0.46, 0.16], [0, y, z + Math.sign(z) * 0.3], materials.edge);
          const bolt = new THREE.Mesh(sharedGeometry('bolt', () => new THREE.SphereGeometry(0.075, 12, 10)), materials.motorCap);
          bolt.position.set(-0.28, y, z + Math.sign(z) * 0.39);
          group.add(bolt);
        }
      });

      // Drive-side gearbox and motor, deliberately offset behind the stand.
      addBox(group, [1.25, 1.45, 1.75], [2.55, 2.95, -2.65], materials.motor);
      addBox(group, [0.95, 0.85, 1.05], [2.55, 4.15, -2.5], materials.frameLight);
      addCylinderZ(group, 0.53, 1.45, [2.55, 2.95, -3.75], materials.motor, 40);
      addCylinderZ(group, 0.27, 0.16, [2.55, 2.95, -4.53], materials.motorCap, 32);
      addBox(group, [0.16, 2.6, 0.18], [-2.28, 2.65, 2.15], materials.yellow);
      addBox(group, [0.16, 2.6, 0.18], [2.28, 2.65, 2.15], materials.yellow);
      addBox(group, [4.5, 0.13, 0.13], [0, 1.25, 2.18], materials.yellow);

      // Status light and selection halo.
      const indicatorMat = new THREE.MeshStandardMaterial({ color: 0x43dfc5, emissive: 0x43dfc5, emissiveIntensity: 0.8 });
      const indicator = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.13, 0.14), indicatorMat);
      indicator.position.set(0, 6.52, 2.16);
      group.add(indicator);
      indicatorMats.push(indicatorMat);

      const haloMat = new THREE.MeshStandardMaterial({ color: 0x43dfc5, emissive: 0x43dfc5, emissiveIntensity: 0.5, transparent: true, opacity: 0.2, side: THREE.DoubleSide });
      const halo = new THREE.Mesh(new THREE.RingGeometry(2.15, 2.32, 72), haloMat);
      halo.rotation.x = -Math.PI / 2;
      halo.position.y = 0.055;
      group.add(halo);
      highlightMats.push(haloMat);

      const selection = new THREE.LineSegments(
        new THREE.EdgesGeometry(new THREE.BoxGeometry(5.05, 6.9, 5.45)),
        new THREE.LineBasicMaterial({ color: 0x38e0ec, transparent: true, opacity: 0.98 })
      );
      selection.position.y = 3.4;
      selection.visible = false;
      group.add(selection);
      selectionFrames.push(selection);

      nameplates.push(makeNameplate(i, group));
      nameplates[i](false, STATUS_COLOR.pending);

      const hit = new THREE.Mesh(new THREE.BoxGeometry(5.15, 7.2, 5.65), new THREE.MeshBasicMaterial({ visible: false }));
      hit.position.y = 3.45;
      hit.userData.standIndex = i;
      group.add(hit);
      clickable.push(hit);

      factory.add(group);
      standsGroup.push(group);
    }

    // Small guide rolls between stands help the strip path read clearly.
    for (const x of [-14, -8.25, -2.75, 2.75, 8.25, 14]) {
      addCylinderZ(factory, 0.18, 2.7, [x, 2.56, 0.15], materials.rollerDark, 32);
    }

    // Five independent flow zones; each zone is driven by its stand's received speed value.
    for (let i = 0; i < 5; i++) {
      const left = standXs[i] - 2.45;
      const length = 4.9;
      const marks = Array.from({ length: 4 }, (_, j) => {
        const mesh = new THREE.Mesh(arrowGeometry, flowMat);
        mesh.rotation.x = -Math.PI / 2;
        mesh.position.set(left + (j + 0.5) * length / 4, 2.642, 0.15);
        mesh.scale.set(0.72, 0.72, 0.72);
        factory.add(mesh);
        return mesh;
      });
      stripZones.push({ left, length, marks, phase: 0 });
    }

    // ---- 마우스 → 스탠드 선택 ----
    const ray = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    const state = { hovered: -1 };

    // 화면 좌표를 -1~1로 바꿔 광선을 쏘고, 맞은 투명 상자의 스탠드 번호를 돌려준다 (없으면 -1)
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
      if (ev.pointerType === 'touch') { pointerLeave(); return; }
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
      renderer.domElement.style.cursor = index >= 0 ? 'pointer' : 'default';
    };

    const click = (ev) => {
      const index = pick(ev);
      if (index >= 0) api.current.select?.(index);
    };

    renderer.domElement.addEventListener('pointermove', pointerMove);
    renderer.domElement.addEventListener('pointerleave', pointerLeave);
    renderer.domElement.addEventListener('click', click);
    renderer.domElement.addEventListener('pointercancel', pointerLeave);
    window.addEventListener('blur', pointerLeave);
    window.addEventListener('scroll', pointerLeave, true);

    // ---- 렌더링 제어 ----
    let needsRender = true;      // 다음 프레임에 반드시 그려야 하는지 (크기 변경 등)
    let lastSignature = '';      // 직전에 그린 화면 상태 요약 (같으면 다시 그릴 필요 없음)
    let visible = true;          // 화면에 보이는지 (스크롤로 벗어나면 false)

    const resize = () => {
      pointerLeave();
      const width = Math.max(host.clientWidth, 300);
      const height = Math.max(host.clientHeight, 250);
      // Update both drawing-buffer and CSS dimensions. Passing false here leaves
      // the canvas at its DPR-scaled intrinsic CSS size and causes page overflow.
      renderer.setSize(width, height, true);
      setView(width / height);
      needsRender = true;
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(host);

    let frameId;
    let active = true;
    let previousFrame = performance.now();
    const rates = [0, 0, 0, 0, 0];   // 스탠드별 현재 회전 속도 (목표 속도로 부드럽게 따라감)

    // 화면 밖이면 루프를 멈추고, 다시 보이면 이어서 돈다
    const visibility = new IntersectionObserver(([entry]) => {
      const nowVisible = entry.isIntersecting;
      if (nowVisible && !visible && active) {
        visible = true;
        needsRender = true;
        previousFrame = performance.now();
        cancelAnimationFrame(frameId);   // 혹시 남은 예약이 있으면 지워 루프가 두 개 돌지 않게
        frameId = requestAnimationFrame(animate);
      } else {
        visible = nowVisible;
      }
    });
    visibility.observe(host);

    // 매 프레임: 롤 회전·스트립 화살표 이동 → 스탠드 색·선택 표시 갱신 → (바뀐 게 있을 때만) 그리기
    const animate = (now = performance.now()) => {
      if (!active || !visible) return;   // 멈춤: 위 IntersectionObserver가 다시 시작시킨다
      const current = api.current.stands || [];
      const t = now * 0.006;
      const dt = Math.max(0, Math.min(0.05, (now - previousFrame) / 1000));   // 프레임 간격(초). 탭 전환 후 큰 점프 방지
      previousFrame = now;
      const moving = api.current.running && api.current.connected && !document.hidden;
      let animating = false;             // 이번 프레임에 움직이는 것이 있는지

      for (let i = 0; i < 5; i++) {
        const raw = current[i]?.speed;
        const speed = raw == null ? 0 : Number(raw);
        const target = moving && Number.isFinite(speed) && speed > 0 ? Math.min(speed, 25) : 0;
        rates[i] = target === 0 ? 0 : rates[i] + (target - rates[i]) * Math.min(1, dt * 8);
        if (rates[i] === 0) continue;    // 멈춘 스탠드는 롤·화살표 계산을 건너뜀
        animating = true;
        const visual = rates[i] * 0.48;
        rollSets[i].forEach((roll, j) => {
          roll.rotation.z = (roll.rotation.z + ROLL_DIRECTIONS[j] * visual * dt) % (Math.PI * 2);
        });
        const zone = stripZones[i];
        zone.phase = (zone.phase + rates[i] * 0.22 * dt) % zone.length;
        zone.marks.forEach((mark, j) => {
          const local = (zone.phase + (j + 0.5) * zone.length / zone.marks.length) % zone.length;
          mark.position.x = zone.left + local;
          mark.visible = local > 0.34 && local < zone.length - 0.34;
        });
      }

      // 상태 요약이 직전과 같으면 색·이름표를 다시 칠할 필요가 없다 (경고 깜빡임은 예외)
      const signature = `${api.current.connected}|${api.current.selected}|${api.current.hovered}|${current.map(st => st?.status).join(',')}`;
      const pulsing = api.current.connected && current.some(st => st?.status === 'warning');   // 경고 표시등 깜빡임
      const changed = signature !== lastSignature;
      lastSignature = signature;

      if (changed || pulsing) standsGroup.forEach((group, i) => {
        const stand = current[i];
        if (!stand) return;
        const statusColor = !api.current.connected ? STATUS_COLOR.pending : STATUS_COLOR[stand.status] || STATUS_COLOR.pending;
        const chosen = api.current.selected === stand.id;
        const hovered = api.current.hovered === i;
        const emphasized = chosen || hovered;
        indicatorMats[i].color.setHex(statusColor);
        indicatorMats[i].emissive.setHex(statusColor);
        indicatorMats[i].emissiveIntensity = stand.status === 'warning' && api.current.connected ? 0.95 + 0.65 * Math.sin(t) : 0.68;
        highlightMats[i].color.setHex(emphasized ? 0x38e0ec : statusColor);
        highlightMats[i].emissive.setHex(emphasized ? 0x38e0ec : statusColor);
        highlightMats[i].emissiveIntensity = chosen ? 1.35 : hovered ? 1.05 : stand.status === 'warning' ? 0.8 : 0.3;
        highlightMats[i].opacity = chosen ? 0.38 : hovered ? 0.27 : 0.12;
        selectionFrames[i].visible = emphasized;
        nameplates[i](emphasized, statusColor);
      });

      // GPU 렌더는 비싸므로(그림자 포함) 화면에 달라질 것이 있을 때만 그린다
      if (needsRender || changed || pulsing || animating) {
        renderer.render(scene, camera);
        needsRender = false;
      }
      frameId = requestAnimationFrame(animate);
    };
    animate();

    // 정리: 루프·이벤트 해제 후 geometry·재질·텍스처를 GPU에서 모두 해제 (공유된 것은 한 번만)
    return () => {
      active = false;
      cancelAnimationFrame(frameId);
      observer.disconnect();
      visibility.disconnect();
      renderer.domElement.removeEventListener('pointermove', pointerMove);
      renderer.domElement.removeEventListener('pointerleave', pointerLeave);
      renderer.domElement.removeEventListener('click', click);
      renderer.domElement.removeEventListener('pointercancel', pointerLeave);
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
      renderer.dispose();
      if (host.contains(renderer.domElement)) host.removeChild(renderer.domElement);
    };
  }, []);

  // 렌더마다 최신 props를 ref에 담아 애니메이션 루프가 읽게 한다
  api.current.stands = stands;
  api.current.running = running;
  api.current.connected = connected;
  api.current.selected = selected;
  api.current.hovered = hover;
  api.current.select = (index) => {
    const id = stands[index]?.id;
    if (id && id !== selected) onSelect?.(id);
  };

  const item = hover === null ? null : stands[hover];

  // 말풍선 위치: 마우스 위쪽에 띄우되, 공간이 없으면 아래로. 패널 밖으로 나가지 않게 자른다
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
        <div className="mill-3d-canvas" ref={mount} role="img" aria-label="5개 스탠드 냉간압연 설비 3D 모델. 마우스를 올려 스탠드를 선택할 수 있습니다." />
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
            <div>압연 속도 <b>{item.speed == null ? '미제공' : item.speed}</b></div>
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

export default memo(StandScene3D);
