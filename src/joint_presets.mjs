import { mirrorState } from './pose_editor.mjs';

// 手の形の見本と、作業者が登録する関節の形(プリセット)。
// 指の角度は [曲げる, ねじる, 開く](指の枠の向き)。右手は左手の鏡写し(mirrorState)で作る。
export const JOINT_PRESET_KEY = 'moju.jointPresets';
export const JOINT_PRESET_LIMIT = 100;
const NAME_LIMIT = 40;

const FIST = { Index: [70, 80, 60], Middle: [80, 85, 60], Ring: [75, 69, 60], Little: [70, 64, 60] };
const THUMB_FIST = [[19, 0, 15], [20, 0, -10], [10, 0, 60]];
const SHAPES = {
  open: { label: '開く', bends: { Index: [0, 0, 0], Middle: [0, 0, 0], Ring: [0, 0, 0], Little: [0, 0, 0] },
    thumb: [[3, 0, 0], [0, 0, -2], [0, 0, 0]] },
  relaxed: { label: '自然', bends: { Index: [12, 18, 12], Middle: [16, 22, 14], Ring: [20, 24, 16], Little: [24, 26, 18] },
    thumb: [[8, 0, 5], [5, 0, -5], [0, 0, 10]] },
  fist: { label: 'グー', bends: FIST, thumb: THUMB_FIST },
  peace: { label: 'チョキ', bends: { ...FIST, Index: [0, 0, 0], Middle: [0, 0, 0] }, thumb: THUMB_FIST },
  point: { label: '指さし', bends: { ...FIST, Index: [0, 0, 0] }, thumb: THUMB_FIST },
};

export const HAND_SHAPES = Object.freeze(Object.entries(SHAPES).map(([id, { label }]) => Object.freeze({ id, label })));

/** 左右を入れ替えた関節の角度(体の関節も指も)。 */
export function mirrorJoints(joints) {
  return mirrorState({ pose: joints, hips: [0, 0, 0] }).pose;
}

/** 手の形の見本を、side('Left' / 'Right')の手の指の角度にする。 */
export function handShape(id, side) {
  const shape = SHAPES[id];
  if (!shape || (side !== 'Left' && side !== 'Right')) return {};
  const left = {};
  for (const [finger, bends] of Object.entries(shape.bends)) {
    bends.forEach((bend, index) => { left[`Left${finger}${index + 1}`] = [bend, 0, 0]; });
  }
  shape.thumb.forEach((angles, index) => { left[`LeftThumb${index + 1}`] = [...angles]; });
  return side === 'Left' ? left : mirrorJoints(left);
}

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const vector = value => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
const cleanName = name => (typeof name === 'string' ? name.trim().slice(0, NAME_LIMIT) : '');
function cleanJoints(value) {
  return Object.fromEntries(Object.entries(record(value) ? value : {})
    .filter(([name, angles]) => /^[A-Za-z][A-Za-z0-9]*$/.test(name) && vector(angles))
    .map(([name, angles]) => [name, [...angles]]));
}

/** 保存した形を読む。壊れた値は捨てる。 */
export function parseJointPresets(text) {
  let value;
  try { value = JSON.parse(text); } catch { return []; }
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const result = [];
  for (const item of value) {
    if (!record(item) || typeof item.id !== 'string' || !item.id || seen.has(item.id)) continue;
    const name = cleanName(item.name);
    const joints = cleanJoints(item.joints);
    if (!name || !Object.keys(joints).length) continue;
    seen.add(item.id);
    result.push({ id: item.id, name, joints });
    if (result.length >= JOINT_PRESET_LIMIT) break;
  }
  return result;
}

/** 形を足す。名前が空なら「形 N」。上限や関節が無いときは同じ一覧を返す。 */
export function addJointPreset(list, name, joints,
  id = `preset-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`) {
  const clean = cleanJoints(joints);
  if (list.length >= JOINT_PRESET_LIMIT || !Object.keys(clean).length) return list;
  let label = cleanName(name);
  if (!label) {
    let number = 1;
    while (list.some(item => item.name === `形 ${number}`)) number++;
    label = `形 ${number}`;
  }
  return [...list, { id, name: label, joints: clean }];
}

export function removeJointPreset(list, id) {
  return list.filter(item => item.id !== id);
}

/** 画面の点({ name, x, y })のうち、四角({ left, top, right, bottom })の中にある関節の名前。 */
export function jointsInRect(points, rect) {
  return points.filter(({ x, y }) => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom)
    .map(({ name }) => name);
}
