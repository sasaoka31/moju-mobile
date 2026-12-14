// 猛獣便: Moju のスマホ版から、怪獣便の中継(Kaiju の relay)の moju の箱へ答えを送る。
//   ・組む: パソコンで出した 8 文字の番号を入れると、中継から合言葉をもらい、この端末に覚える
//   ・同じ場所(sasaoka31.github.io)の Kaiju の Web 版で組んでいれば、その合言葉でも送れる
//   ・パソコンの Claude は tools/moju_post.mjs で moju の箱を読む
export const RELAY_URL = 'https://kaiju-bin-relay.ghost-volkeno-games.workers.dev';
export const POST_TOKEN_KEY = 'moju.post.token';
const KAIJU_TOKEN_KEY = 'kaiju.binRelay.token';
const MEMO_LIMIT = 2000;

/** 送る答えの形をそろえる(どの下書きに、どれを選び、何を書いたか)。 */
export function makeAnswer({ draft, label = '', memo = '', choice = null, at = new Date().toISOString(),
  motion, body, height } = {}) {
  if (typeof draft !== 'string' || !draft) throw new Error('どの下書きへの答えか分かりません');
  return { draft, label: String(label).slice(0, 80), memo: String(memo ?? '').slice(0, MEMO_LIMIT),
    choice: typeof choice === 'string' && choice ? choice.slice(0, 40) : null, at,
    ...(motion === undefined ? {} : { motion }), ...(body === undefined ? {} : { body }),
    ...(height === undefined ? {} : { height }) };
}

export function createPostRelay({ url = RELAY_URL, fetcher = globalThis.fetch?.bind(globalThis),
  storage = globalThis.localStorage } = {}) {
  const read = key => { try { return storage?.getItem(key) || ''; } catch { return ''; } };
  const token = () => read(POST_TOKEN_KEY) || read(KAIJU_TOKEN_KEY);
  async function call(method, path, body, auth = true) {
    const headers = {};
    if (auth) headers.authorization = `Bearer ${token()}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    let response;
    try {
      response = await fetcher(url + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch { throw new Error('中継につながりません(ネットを確かめてください)'); }
    let data = null;
    try { data = await response.json(); } catch { /* 中身なし */ }
    if (response.status === 401 && auth) {
      try { storage?.removeItem(POST_TOKEN_KEY); } catch { /* 覚えていなくてもよい */ }
      throw new Error('パソコンとの組みが外れました。もう一度組んでください');
    }
    if (!response.ok) throw new Error(data?.error || `中継が ${response.status} を返しました`);
    return data;
  }
  return {
    paired: () => !!token(),
    async pair(code, name = 'Moju スマホ') {
      const clean = String(code ?? '').toUpperCase().replace(/[\s-]/g, '');
      if (!/^[A-Z0-9]{8}$/.test(clean)) throw new Error('組む番号は 8 文字です');
      const result = await call('POST', '/pair', { code: clean, name, app: 'moju' }, false);
      if (!result?.token) throw new Error('組めませんでした');
      try { storage?.setItem(POST_TOKEN_KEY, result.token); } catch { throw new Error('この端末には合言葉を覚えられません'); }
      return result.device;
    },
    async send(answer) {
      if (!token()) throw new Error('まだパソコンと組んでいません');
      return call('POST', '/send', { box: 'moju', kind: 'moju-answer', body: makeAnswer(answer) });
    },
    forget() { try { storage?.removeItem(POST_TOKEN_KEY); } catch { /* 覚えていなくてもよい */ } },
  };
}

export const SENT_DRAFTS_KEY = 'moju.post.sentDrafts';
/** 送った下書きを端末に覚える(送ったカードは猛獣便から消す)。Claude が下書きを作り直す(日付や説明が変わる)と、また出す。 */
export function createSentDrafts(storage = globalThis.localStorage) {
  const stamp = info => `${info?.made ?? ''}|${info?.note ?? ''}`;
  let sent = {};
  try {
    const saved = JSON.parse(storage?.getItem(SENT_DRAFTS_KEY) ?? 'null');
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) sent = saved;
  } catch { /* 初めて。 */ }
  const save = () => { try { storage?.setItem(SENT_DRAFTS_KEY, JSON.stringify(sent)); } catch { /* 覚えられなくても送れる。 */ } };
  return {
    isSent: (name, info) => typeof sent[name] === 'string' && sent[name] === stamp(info),
    // 猛獣便から消すカード: この端末で送ったもの、または Claude が取り下げたもの(withdrawn)。
    hidden(name, info) { return Boolean(info?.withdrawn) || this.isSent(name, info); },
    mark(name, info) { sent[name] = stamp(info); save(); },
    unmark(name) { delete sent[name]; save(); },
  };
}

export const COMPARE_MEMO_KEY = 'moju.mobile.compareFeedback';
export const COMPARE_MEMO_LIMIT = MEMO_LIMIT - 100;
export const COMPARE_NONE = 'none';
export const compareDraft = set => `compare:${set.id}`;
const compareRevision = set => ({ made: set.made, note: set.question, withdrawn: set.withdrawn });

export function createCompareFeedback(relay, sentDrafts, storage = globalThis.localStorage) {
  let saved = {};
  try {
    const data = JSON.parse(storage?.getItem(COMPARE_MEMO_KEY) ?? 'null');
    if (data && typeof data === 'object' && !Array.isArray(data)) saved = data;
  } catch { /* 初めて。 */ }
  const sending = new Set();
  const read = set => {
    const { choice, memo } = saved[compareDraft(set)] ?? {};
    return {
      choice: choice === COMPARE_NONE || set.options.some(option => option.key === choice) ? choice : null,
      memo: typeof memo === 'string' ? memo.slice(0, COMPARE_MEMO_LIMIT) : '',
    };
  };
  const hidden = set => sentDrafts.hidden(compareDraft(set), compareRevision(set));
  const canSend = set => {
    const { choice, memo } = read(set);
    return relay.paired() && !hidden(set) && !sending.has(set.id) && !!choice &&
      (choice !== COMPARE_NONE || !!memo.trim());
  };
  return {
    read, hidden, canSend,
    update(set, change) {
      saved[compareDraft(set)] = { ...read(set), ...change };
      try { storage?.setItem(COMPARE_MEMO_KEY, JSON.stringify(saved)); } catch { /* 書き続けられる。 */ }
    },
    async send(set) {
      if (!canSend(set)) return false;
      const { choice, memo } = read(set);
      const option = set.options.find(item => item.key === choice);
      const selected = option ? `${option.key} ${option.label}` : 'どれも違う';
      const draft = compareDraft(set);
      sending.add(set.id);
      try {
        await relay.send({ draft, label: set.title, memo: `選んだ: ${selected}\n${memo}` });
        sentDrafts.mark(draft, compareRevision(set));
        return true;
      } finally { sending.delete(set.id); }
    },
  };
}
