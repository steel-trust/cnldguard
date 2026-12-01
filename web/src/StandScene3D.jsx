import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import * as THREE from 'three';

const STATUS_NAME = { normal: '라벨 정상', pending: '수신 대기', warning: '라벨 이상' };
const STATUS_COLOR = { normal: 0x43dfc5, pending: 0xf4bf65, warning: 0xff687d };

/**
 * SteelTrust 5-Stand tandem cold rolling mill digital twin.
 * Geometry and animation are visual representations for monitoring UI;
 * they are not a dimensionally accurate engineering model or calibrated RPM simulation.
 */
export default function StandScene3D({ stands = [], selected, onSelect, running = false, connected = false }) {
  const mount = useRef(null);
  const api = useRef({});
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

    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.7));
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

    const camera = new THREE.OrthographicCamera(-43, 43, 18.5, -18.5, 0.1, 180);
    // Frame the rolling line itself (pay-off reel → S1~S5 → recoiler, incl. nameplates),
    // not the whole hall. The frustum is fitted to this box for any stage aspect ratio.
    const FIT_BOX = new THREE.Box3(new THREE.Vector3(-20.4, -0.2, -4.9), new THREE.Vector3(20.4, 7.7, 3.4));
    const FIT_PADDING = 1.07; // 1.0 = touching the stage edges
    const fitCorners = [];
    for (const x of [FIT_BOX.min.x, FIT_BOX.max.x]) for (const y of [FIT_BOX.min.y, FIT_BOX.max.y]) for (const z of [FIT_BOX.min.z, FIT_BOX.max.z]) fitCorners.push(new THREE.Vector3(x, y, z));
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

    const addLine = (parent, points, color, opacity = 0.65) => {
      const geometry = new THREE.BufferGeometry().setFromPoints(points.map(p => new THREE.Vector3(...p)));
      const material = new THREE.LineBasicMaterial({ color, transparent: true, opacity });
      const line = new THREE.Line(geometry, material);
      parent.add(line);
      return line;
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
    for (let x = -32; x <= 32; x += 8) {
      addBox(factory, [0.3, 0.3, 13], [x, 11.9, -0.2], materials.frame);
      addBox(factory, [2.0, 0.12, 0.65], [x, 10.85, 1.2], new THREE.MeshStandardMaterial({ color: 0xbfe9f5, emissive: 0x5d9eae, emissiveIntensity: 0.5, metalness: 0.1, roughness: 0.3 }));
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

    // Entry and exit coils with mandrels and support cradles.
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

    const rollSets = [];
    const standsGroup = [];
    const clickable = [];
    const indicatorMats = [];
    const highlightMats = [];
    const nameplates = [];
    const selectionFrames = [];

    const makeRoll = (group, y, radius, length, material) => {
      const pivot = new THREE.Group();
      pivot.position.set(0, y, 0);
      group.add(pivot);
      const body = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, length, 56), material);
      body.rotation.x = Math.PI / 2;
      body.castShadow = true;
      body.receiveShadow = true;
      pivot.add(body);
      for (const z of [-length / 2 + 0.18, 0, length / 2 - 0.18]) {
        const band = new THREE.Mesh(new THREE.TorusGeometry(radius + 0.012, 0.018, 7, 56), materials.rollerDark);
        band.position.z = z;
        pivot.add(band);
      }
      for (const dir of [-1, 1]) {
        addCylinderZ(pivot, radius * 0.38, 0.18, [0, 0, dir * (length / 2 + 0.06)], materials.edge, 32);
        addCylinderZ(pivot, radius * 0.2, 0.24, [0, 0, dir * (length / 2 + 0.18)], materials.dark, 28);
      }
      return pivot;
    };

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
          const bolt = new THREE.Mesh(new THREE.SphereGeometry(0.075, 12, 10), materials.motorCap);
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

    const resize = () => {
      pointerLeave();
      const width = Math.max(host.clientWidth, 300);
      const height = Math.max(host.clientHeight, 250);
      // Update both drawing-buffer and CSS dimensions. Passing false here leaves
      // the canvas at its DPR-scaled intrinsic CSS size and causes page overflow.
      renderer.setSize(width, height, true);
      setView(width / height);
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(host);

    let frameId;
    let active = true;
    let previousFrame = performance.now();
    const rates = [0, 0, 0, 0, 0];
    const animate = (now = performance.now()) => {
      if (!active) return;
      const current = api.current.stands || [];
      const t = now * 0.006;
      const dt = Math.max(0, Math.min(0.05, (now - previousFrame) / 1000));
      previousFrame = now;
      const moving = api.current.running && api.current.connected && !document.hidden;

      for (let i = 0; i < 5; i++) {
        const raw = current[i]?.speed;
        const speed = raw == null ? 0 : Number(raw);
        const target = moving && Number.isFinite(speed) && speed > 0 ? Math.min(speed, 25) : 0;
        rates[i] = target === 0 ? 0 : rates[i] + (target - rates[i]) * Math.min(1, dt * 8);
        const visual = rates[i] * 0.48;
        const directions = [0.58, -1, 1, -0.58];
        rollSets[i].forEach((roll, j) => {
          roll.rotation.z = (roll.rotation.z + directions[j] * visual * dt) % (Math.PI * 2);
        });
        const zone = stripZones[i];
        zone.phase = (zone.phase + rates[i] * 0.22 * dt) % zone.length;
        zone.marks.forEach((mark, j) => {
          const local = (zone.phase + (j + 0.5) * zone.length / zone.marks.length) % zone.length;
          mark.position.x = zone.left + local;
          mark.visible = local > 0.34 && local < zone.length - 0.34;
        });
      }

      standsGroup.forEach((group, i) => {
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

      renderer.render(scene, camera);
      frameId = requestAnimationFrame(animate);
    };
    animate();

    return () => {
      active = false;
      cancelAnimationFrame(frameId);
      observer.disconnect();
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
