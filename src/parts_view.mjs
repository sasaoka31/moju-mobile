import * as THREE from 'three';
import { MARKER_COLORS } from './shape_mesh.mjs';

export const PARTS_TUNING = [
  { key: 'match', label: '合う判定', description: '影と合う割合がこの数以上なら、その部品を選びます。1 は完全に同じです。', default: 0.95, min: 0, max: 1, step: 0.01 },
  { key: 'tube_max', label: '管の太さの倍率の上限', description: '枝を影に合わせて太くできる上限です。2 なら元の2倍まで太くします。', default: 1.8, min: 1, max: 5, step: 0.1 },
  { key: 'refine_steps', label: '箱で直す回数', description: '影に合うよう形を直す回数です。多いほど時間がかかり、0 なら直しません。', default: 50, min: 0, max: 200, step: 1 },
  { key: 'refine_rate', label: '直す強さ', description: '1回で形を直す強さです。小さいほど少しずつ直します。', default: 0.6, min: 0, max: 1, step: 0.05 },
  { key: 'branch_step', label: '枝の刻み', description: '枝分かれを探す段の幅です。小さいほど細かく探します。単位はマスです。', default: 5, min: 1, max: 32, step: 1 },
  { key: 'split_slices', label: '割れた断面の許容', description: '断面が分かれていても積み重ねを使える割合です。0.05 は5%です。', default: 0.05, min: 0, max: 1, step: 0.01 },
  { key: 'wall', label: '壁の厚みの初期値', description: '中が空の部位に使う壁の半分の厚みです。大きいほど壁が厚くなります。', default: 0.03, min: 0.001, max: 0.3, step: 0.001 },
];

export function normalizePartsTuning(value) {
  return Object.fromEntries(PARTS_TUNING.map(info => {
    const number = value?.[info.key];
    const valid = typeof number === 'number' && Number.isFinite(number) &&
      number >= info.min && number <= info.max && (info.step !== 1 || Number.isInteger(number));
    return [info.key, valid ? number : info.default];
  }));
}

// 部位番号は Python の parts_fit.PART_NAMES と同じ順。
const COLORS = ['黄', '赤', '水色', '緑', '紫', '青'].map(name => new THREE.Color(MARKER_COLORS[name]));

export function partsMesh(mesh) {
  const { positions, indices, labels } = mesh ?? {};
  if (!Array.isArray(positions) || !positions.length || positions.length % 3 ||
      !positions.every(Number.isFinite) || !Array.isArray(indices) || !indices.length ||
      indices.length % 3 || !indices.every(i => Number.isInteger(i) && i >= 0 && i < positions.length / 3) ||
      !Array.isArray(labels) || labels.length !== indices.length / 3 ||
      !labels.every(label => Number.isInteger(label) && label >= 1 && label <= 6)) {
    throw new Error('部品の面のデータが壊れています。絵か部品のファイルを選び直してください。');
  }
  // 共有頂点を分け、隣り合う部位の境目でも色を混ぜない。
  const vertices = new Float32Array(indices.length * 3);
  const colors = new Float32Array(indices.length * 3);
  indices.forEach((index, vertex) => {
    vertices.set(positions.slice(index * 3, index * 3 + 3), vertex * 3);
    COLORS[labels[Math.floor(vertex / 3)] - 1].toArray(colors, vertex * 3);
  });
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(vertices, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geometry.computeVertexNormals();
  return new THREE.Mesh(geometry, new THREE.MeshToonMaterial({ vertexColors: true, side: THREE.DoubleSide }));
}
