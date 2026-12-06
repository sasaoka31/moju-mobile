import { DEFAULT_LIMITS, limitsFor } from './joint_limits.mjs';
import { mirrorState } from './pose_editor.mjs';

export const POSE_SHELF_KEY = 'moju.poseShelf';
export const POSE_SHELF_LIMIT = 100;
export const POSE_SHELF_NAME_LIMIT = 80;

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const vector = value => Array.isArray(value) && value.length === 3
  && [value[0], value[1], value[2]].every(Number.isFinite);
const cleanName = value => typeof value === 'string' ? value.trim().slice(0, POSE_SHELF_NAME_LIMIT) : '';
const cleanThumbnail = value => typeof value === 'string' && value.length <= 65536
  && /^data:image\/(?:jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/.test(value) ? value : null;
const knownJoint = joint => (joint !== 'Root' && Object.hasOwn(DEFAULT_LIMITS, joint))
  || (/^(Left|Right)/.test(joint) && !!limitsFor(joint));

function cleanState(state) {
  if (!record(state?.pose) || !vector(state.hips)) return null;
  const joints = Object.entries(state.pose);
  const pose = Object.fromEntries(joints
    .filter(([joint, angles]) => knownJoint(joint) && vector(angles))
    .map(([joint, angles]) => [joint, [...angles]]));
  if (joints.length && !Object.keys(pose).length) return null;
  return { pose, hips: [...state.hips] };
}

export function cleanPoseShelf(value) {
  if (!Array.isArray(value)) return [];
  const shelf = [], ids = new Set();
  for (const item of value) {
    if (!record(item) || typeof item.id !== 'string' || !item.id.trim() || ids.has(item.id)
      || !Number.isFinite(item.createdAt) || item.createdAt < 0) continue;
    const name = cleanName(item.name), state = cleanState(item.state);
    if (!name || !state) continue;
    shelf.push({ id: item.id, name, state, createdAt: item.createdAt, thumbnail: cleanThumbnail(item.thumbnail) });
    ids.add(item.id);
    if (shelf.length === POSE_SHELF_LIMIT) break;
  }
  return shelf;
}

export function parsePoseShelf(value) {
  try { return cleanPoseShelf(JSON.parse(value)); } catch { return []; }
}

export function addShelfPose(shelf, state, { name, thumbnail, createdAt = Date.now() } = {}) {
  if (shelf.length >= POSE_SHELF_LIMIT) return shelf;
  state = cleanState(state);
  if (!state || !Number.isFinite(createdAt) || createdAt < 0) return shelf;
  const ids = new Set(shelf.map(item => item.id));
  let number = 1;
  while (ids.has(`pose-${number}`)) number++;
  const id = `pose-${number}`;
  name = cleanName(name);
  if (!name) {
    const names = new Set(shelf.map(item => item.name));
    number = 1;
    while (names.has(`ポーズ ${number}`)) number++;
    name = `ポーズ ${number}`;
  }
  return [...shelf, { id, name, state, createdAt, thumbnail: cleanThumbnail(thumbnail) }];
}

export function renameShelfPose(shelf, id, name) {
  name = cleanName(name);
  if (!name) return shelf;
  return shelf.map(item => item.id === id ? { ...item, name } : item);
}

export function removeShelfPose(shelf, id) {
  return shelf.filter(item => item.id !== id);
}

export function moveShelfPose(shelf, id, direction) {
  if (direction !== -1 && direction !== 1) return shelf;
  const index = shelf.findIndex(item => item.id === id);
  const next = index + direction;
  if (index < 0 || next < 0 || next >= shelf.length) return shelf;
  const result = [...shelf];
  [result[index], result[next]] = [result[next], result[index]];
  return result;
}

export function mirrorShelfPose(shelf, id) {
  const item = shelf.find(item => item.id === id);
  if (!item || shelf.length >= POSE_SHELF_LIMIT) return shelf;
  const suffix = '（左右反転）';
  return addShelfPose(shelf, mirrorState(item.state), {
    name: item.name.slice(0, POSE_SHELF_NAME_LIMIT - suffix.length) + suffix,
  });
}

const MIRROR_SUFFIX = '（左右反転）';

/** 棚の品をその場で左右反転する(数は増やさない)。名前の（左右反転）は付け外しし、小さな絵は撮り直すまで消す。 */
export function flipShelfPose(shelf, id) {
  const item = shelf.find(entry => entry.id === id);
  if (!item) return shelf;
  const name = item.name.endsWith(MIRROR_SUFFIX) ? item.name.slice(0, -MIRROR_SUFFIX.length).trim()
    : item.name.slice(0, POSE_SHELF_NAME_LIMIT - MIRROR_SUFFIX.length) + MIRROR_SUFFIX;
  return shelf.map(entry => entry.id === id
    ? { ...entry, name: name || entry.name, state: mirrorState(entry.state), thumbnail: null } : entry);
}
