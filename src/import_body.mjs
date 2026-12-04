import * as THREE from 'three';
import { HELPER_DEFS, mannequinJoints } from './mannequin.mjs';

export const IMPORTED_BODIES = [
  { id: 'collector', name: '借金取り(呪祓)', file: '../assets/bodies/imported/collector.glb', height: 1.78 },
  { id: 'mannequin75', name: 'デッサン人形(7.5頭身)', file: '../assets/bodies/imported/mannequin75.glb', height: 1.7 },
];

export const MIXAMO_TO_MOJU = new Map([
  ['Hips', 'Hips'], ['Spine', 'Spine'], ['Spine1', 'Chest'],
  ['Spine2', 'UpperChest'], ['Neck', 'Neck'], ['Head', 'Head'],
  ...['Left', 'Right'].flatMap(side => [
    ['Shoulder', 'Shoulder'], ['Arm', 'UpperArm'], ['ForeArm', 'LowerArm'],
    ['Hand', 'Hand'], ['UpLeg', 'UpperLeg'], ['Leg', 'LowerLeg'],
    ['Foot', 'Foot'], ['ToeBase', 'Toes'],
  ].map(([source, target]) => [side + source, side + target])),
]);

const mixamoName = name => name.replace(/^mixamorig\d*[:_]?/i, '');
const copyJoints = joints => joints.map(joint => ({ ...joint, position: [...joint.position] }));
const copyMaterial = material => Array.isArray(material)
  ? material.map(item => item.clone()) : material.clone();

function remapWeights(mesh, indices) {
  const sourceIndices = mesh.geometry.getAttribute('skinIndex');
  const sourceWeights = mesh.geometry.getAttribute('skinWeight');
  const count = mesh.geometry.getAttribute('position').count;
  if (!sourceIndices || !sourceWeights || sourceIndices.itemSize !== 4
      || sourceWeights.itemSize !== 4 || sourceIndices.count !== count || sourceWeights.count !== count) {
    throw new Error(`頂点ごとに4つの骨と重みを用意してください: ${mesh.name}`);
  }
  const targets = mesh.skeleton.bones.map(bone => {
    for (let parent = bone; parent; parent = parent.parent) {
      if (!parent.isBone) continue;
      const name = MIXAMO_TO_MOJU.get(mixamoName(parent.name));
      if (name) return indices.get(name);
    }
    // 対応する親がない最上位の補助骨は、体全体を動かす Root へ寄せる。
    return indices.get('Root');
  });
  const skinIndex = new Uint16Array(count * 4);
  const skinWeight = new Float32Array(count * 4);
  for (let vertex = 0; vertex < count; vertex++) {
    const combined = new Map();
    for (let slot = 0; slot < 4; slot++) {
      const weight = sourceWeights.getComponent(vertex, slot);
      if (!Number.isFinite(weight) || weight < 0) {
        throw new Error(`骨の重みは0以上の有限数にしてください: ${mesh.name}`);
      }
      if (weight === 0) continue;
      const target = targets[sourceIndices.getComponent(vertex, slot)];
      if (target === undefined) throw new Error(`頂点の骨が見つかりません: ${mesh.name}`);
      combined.set(target, (combined.get(target) ?? 0) + weight);
    }
    const total = [...combined.values()].reduce((sum, weight) => sum + weight, 0);
    if (total === 0) combined.set(indices.get('Hips'), 1);
    let slot = 0;
    for (const [target, weight] of combined) {
      skinIndex[vertex * 4 + slot] = target;
      skinWeight[vertex * 4 + slot] = weight / (total || 1);
      slot++;
    }
  }
  return {
    skinIndex: new THREE.Uint16BufferAttribute(skinIndex, 4),
    skinWeight: new THREE.Float32BufferAttribute(skinWeight, 4),
  };
}

/** Mixamo のバインド時の形を、回転なしの Moju 23関節へ付け替える。元の姿勢や資産は変更しない。 */
export function importRiggedBody(scene, { height = 1.7 } = {}) {
  if (!scene?.isObject3D) throw new Error('読み込んだ人形の scene を用意してください');
  if (!Number.isFinite(height) || height <= 0) throw new Error('身長は正の有限数にしてください');
  scene.updateWorldMatrix(true, true);
  const sourceMeshes = [];
  const sourceBones = new Map();
  const restPositions = new Map();
  scene.traverse(object => {
    if (object.isBone) sourceBones.set(mixamoName(object.name), object);
    if (object.isSkinnedMesh) sourceMeshes.push(object);
  });
  for (const mesh of sourceMeshes) {
    mesh.skeleton.bones.forEach((bone, index) => {
      const name = mixamoName(bone.name);
      sourceBones.set(name, bone);
      // 現在のアニメーション姿勢ではなく、逆バインド行列から立ち姿の世界座標を復元する。
      const rest = mesh.skeleton.boneInverses[index].clone().invert();
      restPositions.set(name, new THREE.Vector3().setFromMatrixPosition(rest));
    });
  }
  const missing = [...MIXAMO_TO_MOJU.keys()].filter(name => !sourceBones.has(name));
  if (missing.length) throw new Error(`Mixamo 形式の骨が見つかりません: ${missing.join(', ')}`);
  if (!sourceMeshes.length) throw new Error('取り込む人形に SkinnedMesh がありません');

  const joints = mannequinJoints();
  const indices = new Map(joints.map((joint, index) => [joint.name, index]));
  const box = new THREE.Box3();
  const point = new THREE.Vector3();
  const templates = sourceMeshes.map(mesh => {
    // バインド時には boneWorld * boneInverse が単位行列になる。
    // bindMatrix で世界座標にすればよく、現在の mesh.matrixWorld を重ねて掛けない。
    const geometry = mesh.geometry.clone().applyMatrix4(mesh.bindMatrix);
    const position = geometry.getAttribute('position');
    for (let i = 0; i < position.count; i++) box.expandByPoint(point.fromBufferAttribute(position, i));
    const { skinIndex, skinWeight } = remapWeights(mesh, indices);
    geometry.setAttribute('skinIndex', skinIndex);
    geometry.setAttribute('skinWeight', skinWeight);
    return { name: mesh.name, geometry, material: copyMaterial(mesh.material) };
  });
  const sourceHeight = box.max.y - box.min.y;
  if (!Number.isFinite(sourceHeight) || sourceHeight <= 0) throw new Error('立ち姿の頂点の高さを確認してください');
  const restPosition = name => restPositions.get(name)
    ?? sourceBones.get(name).getWorldPosition(new THREE.Vector3());
  const hips = restPosition('Hips');
  const scale = height / sourceHeight;
  const offset = new THREE.Vector3(-hips.x, -box.min.y, -hips.z).multiplyScalar(scale);
  const normalization = new THREE.Matrix4().makeScale(scale, scale, scale).setPosition(offset);
  for (const template of templates) template.geometry.applyMatrix4(normalization);
  for (const [source, target] of MIXAMO_TO_MOJU) {
    joints[indices.get(target)].position = restPosition(source).clone().applyMatrix4(normalization).toArray();
  }

  function build() {
    const bodyJoints = copyJoints(joints);
    const byName = new Map(bodyJoints.map(joint => [joint.name, joint]));
    const group = new THREE.Group();
    group.name = '取り込んだ人形';
    const bones = Object.create(null);
    for (const joint of bodyJoints) {
      const bone = new THREE.Bone();
      bone.name = joint.name;
      bone.position.fromArray(joint.position);
      bones[joint.name] = bone;
      if (joint.parent === null) group.add(bone);
      else {
        bone.position.sub(new THREE.Vector3().fromArray(byName.get(joint.parent).position));
        bones[joint.parent].add(bone);
      }
    }
    const helpers = Object.create(null);
    for (const [name, parentName, sourceName] of HELPER_DEFS) {
      const helper = new THREE.Bone();
      helper.name = name;
      helper.position.copy(bones[sourceName].position);
      bones[parentName].add(helper);
      helpers[name] = helper;
    }
    group.updateMatrixWorld(true);
    const skeleton = new THREE.Skeleton([
      ...bodyJoints.map(joint => bones[joint.name]), ...HELPER_DEFS.map(([name]) => helpers[name]),
    ]);
    const meshes = templates.map(template => {
      const mesh = new THREE.SkinnedMesh(template.geometry.clone(), copyMaterial(template.material));
      mesh.name = template.name;
      group.add(mesh);
      mesh.bind(skeleton, new THREE.Matrix4());
      return mesh;
    });
    group.updateMatrixWorld(true);
    return { group, skeleton, meshes, bones, helpers, joints: bodyJoints };
  }

  return { joints: copyJoints(joints), build };
}
