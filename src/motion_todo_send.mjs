import { normalizeCustomMotion } from './custom_motion.mjs';
import { MOTION_TODO, motionTodoStatus } from './motion_todo.mjs';

const STORAGE_KEY = 'moju.mobile.motionTodo.send';
export const MOTION_MEMO_LIMIT = 2000;
export const MOTION_PAIR_HELP = '「猛獣便」タブで、パソコンと組む番号を入れてください。';

export function motionTodoAnswers(state, progress) {
  return new Map(MOTION_TODO.flatMap(task => {
    const { name, status } = motionTodoStatus(task, state.custom, progress);
    if (status === 'pending') return [];
    const motion = normalizeCustomMotion(state.custom.find(item => item.name === name));
    return [[task.id, {
      done: status === 'done',
      answer: { draft: `motion:${motion.name}`, label: motion.label, motion,
        body: state.body ?? state.preset, height: state.body ? state.importedHeight : state.params.height },
    }]];
  }));
}

// ポーズの関節の並び順に関係なく、送ったときと今の中身を比べる。
const revision = answer => JSON.stringify(answer, (_, value) =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);

export function createMotionTodoSender(relay, storage = globalThis.localStorage) {
  let saved = {};
  try {
    const data = JSON.parse(storage?.getItem(STORAGE_KEY) ?? 'null');
    if (data && typeof data === 'object' && !Array.isArray(data)) saved = data;
  } catch { /* 初めて開いたときと同じ状態で始める。 */ }
  const write = (draft, entry) => {
    saved[draft] = entry;
    try { storage?.setItem(STORAGE_KEY, JSON.stringify(saved)); } catch { /* この画面では覚えておく。 */ }
  };
  const receipt = answer => {
    const entry = saved[answer.draft];
    return { at: entry?.at, changed: !!entry?.at && entry.revision !== revision(answer) };
  };
  const needsSend = answer => {
    const { at, changed } = receipt(answer);
    return !at || changed;
  };
  const pending = rows => [...rows.values()].filter(row => row.done && needsSend(row.answer)).map(row => row.answer);
  const memo = answer => saved[answer.draft]?.memo ?? '';
  let busy = false;
  async function send(answers) {
    const sent = [];
    if (busy) return { sent };
    busy = true;
    try {
      for (const answer of answers) {
        if (!needsSend(answer)) continue;
        try {
          if (!relay.paired()) throw new Error(MOTION_PAIR_HELP);
          const stamp = revision(answer);
          const at = new Date().toISOString();
          await relay.send({ ...answer, memo: memo(answer), at });
          write(answer.draft, { revision: stamp, at });
          sent.push(answer);
        } catch (error) {
          return { sent, failed: answer, error };
        }
      }
      return { sent };
    } finally { busy = false; }
  }
  return {
    busy: () => busy, receipt, pending, memo, send,
    rememberMemo(answer, value) {
      if (!busy) write(answer.draft, { ...saved[answer.draft], memo: value.slice(0, MOTION_MEMO_LIMIT) });
    },
  };
}
