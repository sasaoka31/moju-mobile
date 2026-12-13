import { CylinderGeometry, Group, Mesh, MeshStandardMaterial, Object3D } from 'three';

// 「比べる」の間だけ、デッサン人形の手に付ける簡単な棒(長さ約 70cm、先が少し太い)。
// 棒は手首の骨の子として付けるので、握った手と一緒に動く。書き出し・保存には入れない
// (書き出しは別に作った体で行い、ここで付けた棒は clear で外して片付ける)。
function buildStick({ butt, tip }) {
  const group = new Group();
  group.name = 'CompareHoldStick';
  group.userData.compareHold = true;
  const part = (radiusBack, radiusFront, from, to) => {
    const geometry = new CylinderGeometry(radiusFront, radiusBack, to - from, 12);
    geometry.rotateX(Math.PI / 2);
    geometry.translate(0, 0, (from + to) / 2);
    const mesh = new Mesh(geometry, new MeshStandardMaterial({ color: 0x8a5a2b, roughness: 0.8 }));
    mesh.frustumCulled = false;
    return mesh;
  };
  const neck = tip * 0.7;
  group.add(part(0.012, 0.012, -butt, neck), part(0.03, 0.03, neck, tip));
  for (const [name, z] of [['tip', tip], ['butt', -butt]]) {
    const marker = new Object3D();
    marker.name = name;
    marker.position.set(0, 0, z);
    group.add(marker);
  }
  return group;
}

export function createCompareHold({ getBody }) {
  let current = null;
  function clear() {
    if (!current) return;
    current.removeFromParent();
    current.traverse(node => { node.geometry?.dispose(); node.material?.dispose(); });
    current = null;
  }
  function show(set) {
    clear();
    const hold = set?.hold;
    const bone = hold && getBody()?.bones?.[hold.bone];
    if (!bone) return false;
    current = buildStick(hold);
    bone.add(current);
    return true;
  }
  return { show, clear, shown: () => !!current, stick: () => current };
}
