// スマホ版の新しい版を確かめる。公開場所(GitHub Pages)はファイルを最大 10 分ほどブラウザに覚えさせるので、
// 新しい版が出ていたら、小さなファイルを取り直してから読み込む(大きな体のファイルなどは取り直さない)。
export const VERSION_KEY = 'moju.mobile.version';
const SKIP = /\.(glb|gltf|bin|png|jpe?g|webp|task|wasm|tflite)$/i;

/** version.json の一覧から、取り直すファイル(公開場所の中の相対パス)を選ぶ。 */
export function filesToRefresh(version) {
  return (Array.isArray(version?.paths) ? version.paths : [])
    .filter(path => typeof path === 'string' && path && !path.startsWith('/') && !path.includes('..') &&
      path !== 'version.json' && !SKIP.test(path));
}

/** 公開場所の最新の版を読む。読めなければ null。 */
export async function latestVersion({ base, fetcher = fetch } = {}) {
  try {
    const response = await fetcher(new URL('version.json', base), { cache: 'no-store' });
    if (!response.ok) return null;
    const version = await response.json();
    return typeof version?.hash === 'string' && version.hash ? version : null;
  } catch { return null; }
}

/** 前に開いた版と違えば、小さなファイルを取り直して覚えている版を新しくする。 */
export async function refreshIfNew({ base = new URL('../', import.meta.url), fetcher = fetch,
  storage = globalThis.localStorage } = {}) {
  const version = await latestVersion({ base, fetcher });
  if (!version) return { checked: false, changed: false, refreshed: 0 };
  let seen = null;
  try { seen = storage?.getItem(VERSION_KEY) ?? null; } catch { /* 覚えられない端末でも開く。 */ }
  if (seen === version.hash) return { checked: true, changed: false, refreshed: 0, version };
  const files = filesToRefresh(version);
  await Promise.all(files.map(path => fetcher(new URL(path, base), { cache: 'reload' }).catch(() => null)));
  try { storage?.setItem(VERSION_KEY, version.hash); } catch { /* 覚えられなくても続ける。 */ }
  return { checked: true, changed: true, refreshed: files.length, version };
}
