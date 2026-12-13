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
export async function latestVersion({ base = new URL('../', import.meta.url), fetcher = fetch, fresh = false } = {}) {
  try {
    const url = new URL('version.json', base);
    // ブラウザと公開場所の途中にあるキャッシュを避ける。
    if (fresh) url.searchParams.set('check', String(Date.now()));
    const response = await fetcher(url, { cache: 'no-store' });
    if (!response.ok) return null;
    const version = await response.json();
    return typeof version?.hash === 'string' && version.hash ? version : null;
  } catch { return null; }
}

/** 前に開いた版と違えば、小さなファイルを取り直して覚えている版を新しくする。 */
export async function refreshIfNew({ base = new URL('../', import.meta.url), fetcher = fetch,
  storage, runningHash, needsRepair = () => false, fresh = false } = {}) {
  const version = await latestVersion({ base, fetcher, fresh });
  if (!version) return { checked: false, changed: false, refreshed: 0 };
  let seen = null;
  try {
    if (storage === undefined) storage = globalThis.localStorage;
    seen = storage?.getItem(VERSION_KEY) ?? null;
  } catch { /* 覚えられない端末でも開く。 */ }
  const changed = (runningHash === undefined ? seen : runningHash) !== version.hash;
  const repair = needsRepair();
  if (!changed && !repair) return { checked: true, changed, refreshed: 0, version };
  const files = filesToRefresh(version);
  const results = await Promise.all(files.map(async path => {
    try {
      const response = await fetcher(new URL(path, base), { cache: 'reload' });
      if (!response.ok) return false;
      if (response.body) await response.arrayBuffer();
      return true;
    } catch { return false; }
  }));
  const refreshed = results.filter(Boolean).length;
  if (refreshed !== files.length) {
    // 同じ版の取り直しに失敗した場合も、次に開くときにもう一度試す。
    try {
      if (storage?.getItem(VERSION_KEY) === version.hash) storage.removeItem(VERSION_KEY);
    } catch { /* 覚えている版を変えられなくても続ける。 */ }
    return { checked: true, changed, refreshed, version, failed: true };
  }
  try { storage?.setItem(VERSION_KEY, version.hash); } catch { /* 覚えられなくても続ける。 */ }
  return { checked: true, changed, refreshed, version, repair };
}

export async function updateMobile({ runningHash, hasLoadFailed, reload, showStatus, ...options }) {
  const result = await refreshIfNew({ ...options, runningHash, needsRepair: hasLoadFailed, fresh: true });
  if (!result.checked || result.failed) {
    showStatus('つながりません。電波のよい所でもう一度押してください');
    if (hasLoadFailed()) reload();
  } else if (result.changed || result.repair) {
    showStatus('');
    reload();
  } else {
    showStatus('最新です', 3000);
  }
}
