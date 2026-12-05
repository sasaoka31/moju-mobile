import * as THREE from 'three';
import { HELPER_DEFS, mannequinJoints } from './mannequin.mjs';
import { MANNEQUIN75_JOINT_NUMBERS } from './joint_limits.mjs';

export const DEFAULT_CHEST_BEND = Object.freeze({ enabled: true, softness: 0.5 });
const TORSO_PARTS = ['pelvis', 'abdomen', 'chest'];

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
const copyJoints = joints => joints.map(joint => ({ ...joint, position: [...joint.position],
  ...(joint.frame && { frame: { bend: [...joint.frame.bend], twist: [...joint.frame.twist], spread: [...joint.frame.spread] } }),
}));
const copyMaterial = material => Array.isArray(material)
  ? material.map(item => item.clone()) : material.clone();

function fingerDefinitions(sourceBones) {
  const definitions = [];
  for (const side of ['Left', 'Right']) {
    for (const [sourceFinger, finger] of [
      ['Thumb', 'Thumb'], ['Index', 'Index'], ['Middle', 'Middle'], ['Ring', 'Ring'], ['Pinky', 'Little'],
    ]) {
      const sourcePrefix = `${side}Hand${sourceFinger}`;
      const segments = [1, 2, 3].map(segment => `${sourcePrefix}${segment}`);
      // 3節そろった指を使い、単独の指骨や collector の4番まである指は手にまとめる。
      if (segments.some(source => !sourceBones.has(source)) || sourceBones.has(`${sourcePrefix}4`)) continue;
      let parent = `${side}Hand`;
      for (const [index, source] of segments.entries()) {
        const name = `${side}${finger}${index + 1}`;
        definitions.push({ source, name, parent });
        parent = name;
      }
    }
    for (let toe = 1; toe <= 5; toe++) {
      const name = `${side}Toe${toe}`;
      if (sourceBones.has(name)) definitions.push({ source: name, name, parent: `${side}Toes` });
    }
  }
  return definitions;
}

function fingerFrame(twist, across, curlToward) {
  if (twist.lengthSq() < 1e-12) twist.set(0, 0, 1);
  twist.normalize();
  const row = across.clone().addScaledVector(twist, -across.dot(twist));
  if (row.lengthSq() < 1e-12) row.crossVectors(twist, curlToward);
  if (row.lengthSq() < 1e-12) {
    row.set(Math.abs(twist.x) < 0.9 ? 1 : 0, Math.abs(twist.x) < 0.9 ? 0 : 1, 0);
    row.addScaledVector(twist, -row.dot(twist));
  }
  row.normalize();
  const spread = new THREE.Vector3().crossVectors(twist, row);
  const bend = row.clone();
  // 正の開きは指の並びに沿わせ、曲げだけを握り込む側にそろえる。
  if (spread.dot(curlToward) > 0) bend.negate();
  return { bend: bend.toArray(), twist: twist.toArray(), spread: spread.toArray() };
}

function setFingerFrames(joints, extraJoints) {
  if (!extraJoints.length) return;
  const positions = new Map([...joints, ...extraJoints].map(({ name, position }) => [name, new THREE.Vector3(...position)]));
  for (const side of ['Left', 'Right']) {
    const at = name => positions.get(side + name);
    const hand = at('Hand');
    const roots = ['Index1', 'Middle1', 'Ring1', 'Little1'].map(at).filter(Boolean);
    const index = roots[0] ?? hand;
    const row = roots.length > 1 ? roots.at(-1).clone().sub(index) : new THREE.Vector3(0, 0, -1);
    const palm = at('Thumb3')?.clone().sub(index) ?? new THREE.Vector3(side === 'Left' ? -1 : 1, 0, 0);
    const thumbCurl = index.clone().sub(at('Thumb1') ?? hand);
    // 足指の骨は1節なので、足首からつま先への床面上の向きを使う。
    const forward = at('Toes').clone().sub(at('Foot')).setY(0);
    const toes = ['Toe1', 'Toe2', 'Toe3', 'Toe4', 'Toe5'].map(at).filter(Boolean);
    const toeRow = toes.length > 1 ? toes.at(-1).clone().sub(toes[0]).setY(0) : new THREE.Vector3(side === 'Left' ? -1 : 1, 0, 0);
    for (const joint of extraJoints.filter(({ name }) => name.startsWith(side))) {
      const finger = joint.name.slice(side.length, -1);
      if (finger === 'Toe') {
        joint.frame = fingerFrame(forward.clone(), toeRow, new THREE.Vector3(0, -1, 0));
      } else {
        const segment = Number(joint.name.at(-1));
        const start = Math.min(segment, 2);
        const twist = at(finger + (start + 1)).clone().sub(at(finger + start));
        joint.frame = fingerFrame(twist, row, finger === 'Thumb' ? thumbCurl : palm);
      }
    }
  }
}

function remapWeights(mesh, indices, sourceNames) {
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
      const name = sourceNames.get(mixamoName(parent.name));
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

/** Mixamo のバインド時の形を、回転なしの Moju 23関節と対応する指の骨へ付け替える。 */
export function importRiggedBody(scene, { height = 1.7, id } = {}) {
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
  const mannequin75 = id === 'mannequin75';
  const indices = new Map(joints.map((joint, index) => [joint.name, index]));
  const fingers = fingerDefinitions(sourceBones);
  const sourceNames = new Map(MIXAMO_TO_MOJU);
  for (const [index, { source, name }] of fingers.entries()) {
    sourceNames.set(source, name);
    indices.set(name, joints.length + HELPER_DEFS.length + index);
  }
  const box = new THREE.Box3();
  const point = new THREE.Vector3();
  const templates = sourceMeshes.map(mesh => {
    // バインド時には boneWorld * boneInverse が単位行列になる。
    // bindMatrix で世界座標にすればよく、現在の mesh.matrixWorld を重ねて掛けない。
    const geometry = mesh.geometry.clone().applyMatrix4(mesh.bindMatrix);
    const position = geometry.getAttribute('position');
    for (let i = 0; i < position.count; i++) box.expandByPoint(point.fromBufferAttribute(position, i));
    const { skinIndex, skinWeight } = remapWeights(mesh, indices, sourceNames);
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
  const chestBend = mannequin75 ? { ...DEFAULT_CHEST_BEND } : null;
  let torsoBounds;
  if (mannequin75) {
    torsoBounds = Object.fromEntries(TORSO_PARTS.map(name => {
      const template = templates.find(part => part.name === name);
      if (!template) throw new Error(`デッサン人形の部品が見つかりません: ${name}`);
      template.geometry.computeBoundingBox();
      return [name, template.geometry.boundingBox];
    }));
    const spine = joints[indices.get('Spine')];
    // 腰とおなかが重なる区間の中央を、新しい回転軸にする。
    spine.position[1] = (torsoBounds.abdomen.min.y + torsoBounds.pelvis.max.y) / 2;
    spine.label = '腰';
    joints[indices.get('Hips')].label = '腰の土台';
    joints[indices.get('Chest')].label = '背骨';
    joints[indices.get('Neck')].parent = 'Chest';
    for (const side of ['Right', 'Left']) {
      const clavicle = joints[indices.get(`${side}Shoulder`)];
      clavicle.parent = 'Chest';
      clavicle.displayParent = 'Neck';
      // 表示の線を腰へ引く。スキンとIKでは脚を固定側の Hips に付ける。
      joints[indices.get(`${side}UpperLeg`)].displayParent = spine.name;
    }
    for (const name of ['Hips', 'UpperChest']) joints[indices.get(name)].rotationLocked = true;
  }
  const extraJoints = fingers.map(({ source, name, parent }) => ({
    name, parent, position: restPosition(source).clone().applyMatrix4(normalization).toArray(),
  }));
  setFingerFrames(joints, extraJoints);
  const visibleJoints = list => Object.keys(MANNEQUIN75_JOINT_NUMBERS)
    .map(name => list.find(joint => joint.name === name)).filter(Boolean);
  const fixedNames = new Set(joints.filter(joint => joint.rotationLocked).map(joint => joint.name));
  const preparedClips = new WeakMap();

  function prepareCustomMotion(motion) {
    return { ...motion, keys: motion.keys.map(key => ({
      ...key, pose: Object.fromEntries(Object.entries(key.pose).filter(([name]) => !fixedNames.has(name))),
    })) };
  }

  function prepareClip(clip) {
    if (preparedClips.has(clip)) return preparedClips.get(clip);
    const tracks = new Map(clip.tracks.map(track => [track.name, track]));
    const hipsTurn = tracks.get('Hips.quaternion');
    if (hipsTurn?.values.some((value, index) => index % 4 !== 3 && Math.abs(value) > 1e-8)) {
      const rootTurn = tracks.get('Root.quaternion');
      const hipsMove = tracks.get('Hips.position');
      const times = [...new Set([hipsTurn, rootTurn, hipsMove].filter(Boolean)
        .flatMap(track => Array.from(track.times)))].sort((a, b) => a - b);
      const hipRotationAt = hipsTurn.createInterpolant();
      const rootRotationAt = rootTurn?.createInterpolant();
      const hipPositionAt = hipsMove?.createInterpolant();
      const hipsRest = joints[indices.get('Hips')].position.map((value, axis) =>
        value - joints[indices.get('Root')].position[axis]);
      const hipRotation = new THREE.Quaternion(), rootRotation = new THREE.Quaternion();
      const position = new THREE.Vector3(), turns = [], moves = [];
      for (const time of times) {
        hipRotation.fromArray(hipRotationAt.evaluate(time)).normalize();
        if (rootRotationAt) rootRotation.fromArray(rootRotationAt.evaluate(time));
        else rootRotation.identity();
        // Hips の回転を Root に移し、Hips のワールド位置を保つ。
        rootRotation.multiply(hipRotation).normalize().toArray(turns, turns.length);
        position.fromArray(hipPositionAt?.evaluate(time) ?? hipsRest)
          .applyQuaternion(hipRotation.invert()).toArray(moves, moves.length);
      }
      tracks.set('Root.quaternion', new THREE.QuaternionKeyframeTrack('Root.quaternion', times, turns));
      tracks.set('Hips.position', new THREE.VectorKeyframeTrack('Hips.position', times, moves));
    }
    for (const name of fixedNames) {
      const track = tracks.get(`${name}.quaternion`);
      if (!track) continue;
      const values = new Float32Array(track.values.length);
      for (let i = 3; i < values.length; i += 4) values[i] = 1;
      tracks.set(track.name, new THREE.QuaternionKeyframeTrack(track.name, track.times, values));
    }
    const result = new THREE.AnimationClip(clip.name, clip.duration, [...tracks.values()], clip.blendMode);
    if (clip.userData) result.userData = clip.userData;
    preparedClips.set(clip, result);
    return result;
  }

  function setChestBend({ enabled, softness }) {
    chestBend.enabled = Boolean(enabled);
    chestBend.softness = Number.isFinite(softness) ? THREE.MathUtils.clamp(softness, 0, 1) : DEFAULT_CHEST_BEND.softness;
  }

  function build() {
    const bodyJoints = copyJoints(joints);
    const byName = new Map([...bodyJoints, ...extraJoints].map(joint => [joint.name, joint]));
    const group = new THREE.Group();
    group.name = '取り込んだ人形';
    const bones = Object.create(null);
    for (const joint of bodyJoints) {
      const bone = new THREE.Bone();
      bone.name = joint.name;
      if (joint.rotationLocked) bone.userData.rotationLocked = true;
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
    const extraBones = Object.create(null);
    for (const joint of extraJoints) {
      const bone = new THREE.Bone();
      bone.name = joint.name;
      bone.position.fromArray(joint.position)
        .sub(new THREE.Vector3().fromArray(byName.get(joint.parent).position));
      const parent = bones[joint.parent] ?? extraBones[joint.parent];
      parent.add(bone);
      extraBones[joint.name] = bone;
    }
    group.updateMatrixWorld(true);
    const skeleton = new THREE.Skeleton([
      ...bodyJoints.map(joint => bones[joint.name]), ...HELPER_DEFS.map(([name]) => helpers[name]),
      ...extraJoints.map(joint => extraBones[joint.name]),
    ]);
    const meshes = templates.map(template => {
      const mesh = new THREE.SkinnedMesh(template.geometry.clone(), copyMaterial(template.material));
      mesh.name = template.name;
      group.add(mesh);
      mesh.bind(skeleton, new THREE.Matrix4());
      return mesh;
    });
    let syncChestBend;
    if (chestBend) {
      const torso = meshes.filter(mesh => TORSO_PARTS.includes(mesh.name)).map(({ geometry }) => {
        const { position, skinIndex, skinWeight } = geometry.attributes;
        return { position, skinIndex, skinWeight,
          rigidIndices: skinIndex.array.slice(), rigidWeights: skinWeight.array.slice() };
      });
      const { pelvis, abdomen, chest } = torsoBounds;
      const hipsIndex = indices.get('Hips'), waistIndex = indices.get('Spine'), chestIndex = indices.get('Chest');
      const waistJoin = byName.get('Spine').position[1];
      const chestJoin = (chest.min.y + abdomen.max.y) / 2;
      const abdomenMiddle = (waistJoin + chestJoin) / 2;
      let previousStrength;
      syncChestBend = () => {
        const strength = chestBend.enabled ? chestBend.softness : -1;
        if (strength === previousStrength) return;
        previousStrength = strength;
        // 脚に近い骨盤の下端は固定し、腹部の中央で腰と背骨の移行区間を分ける。
        const abdomenFraction = 0.7 + 0.3 * strength;
        const waistStart = THREE.MathUtils.lerp(waistJoin, pelvis.min.y, 0.2 + 0.15 * strength);
        const waistEnd = THREE.MathUtils.lerp(waistJoin, abdomenMiddle, abdomenFraction);
        const chestStart = THREE.MathUtils.lerp(chestJoin, abdomenMiddle, abdomenFraction);
        const chestEnd = THREE.MathUtils.lerp(chestJoin, chest.max.y, 0.2 + 0.7 * strength);
        for (const { position, skinIndex, skinWeight, rigidIndices, rigidWeights } of torso) {
          if (chestBend.enabled) {
            // 部品をまたいで同じ高さに同じ重みを使い、重なる面を一緒に曲げる。
            for (let vertex = 0; vertex < position.count; vertex++) {
              const y = position.getY(vertex);
              const aboveHips = THREE.MathUtils.smoothstep(y, waistStart, waistEnd);
              const chestWeight = THREE.MathUtils.smoothstep(y, chestStart, chestEnd);
              skinIndex.setXYZW(vertex, hipsIndex, waistIndex, chestIndex, 0);
              skinWeight.setXYZW(vertex, 1 - aboveHips, aboveHips - chestWeight, chestWeight, 0);
            }
          } else {
            skinIndex.array.set(rigidIndices);
            skinWeight.array.set(rigidWeights);
          }
          skinIndex.needsUpdate = true;
          skinWeight.needsUpdate = true;
        }
      };
      syncChestBend();
    }
    group.updateMatrixWorld(true);
    const bodyExtraJoints = copyJoints(extraJoints);
    return { group, skeleton, meshes, bones, helpers, joints: bodyJoints, extraBones, extraJoints: bodyExtraJoints,
      ...(mannequin75 && { poseJoints: visibleJoints(bodyJoints), syncChestBend }) };
  }

  const rigJoints = copyJoints(joints);
  return { joints: rigJoints, extraJoints: copyJoints(extraJoints), build,
    ...(mannequin75 && { poseJoints: visibleJoints(rigJoints), chestBend, setChestBend, prepareClip, prepareCustomMotion }) };
}
