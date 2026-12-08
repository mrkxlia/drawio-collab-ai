// Scripted model for the E2E tests (AI_PROVIDER=mock, only with
// COLLAB_TEST_HOOKS=1). A test registers a script under a name
// (POST /__test/ai-script?name=...) and starts its prompt with
// "[[mock:<name>]]". A script is a list of turns:
//   { text?: "...", tools?: [{ name, input }], delay?: ms, stop?: "end_turn" | "max_tokens" | "refusal",
//     error?: 429 | 500 }
// Turn N answers the N-th model call of a run. The requests the mock got are
// kept for the tests (GET /__test/ai-last).

const scripts = new Map();
export const mockLog = [];

export function setMockScript(name, script) {
  scripts.set(name, script);
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); });
});

function promptOf(messages) {
  const first = messages[0];
  const blocks = typeof first.content === 'string' ? [{ type: 'text', text: first.content }] : first.content;
  return blocks.filter(b => b.type === 'text').map(b => b.text).join('\n');
}

export function createMockProvider() {
  let calls = 0;
  return {
    name: 'mock',
    maxTokens: 2000, // what the limits hold per call
    accepts: { image: true, pdf: true },
    model: 'mock',
    async turn({ system, tools, messages, signal, onText }) {
      mockLog.push({ system, tools: tools.map(t => t.name), messages: JSON.parse(JSON.stringify(messages)) });
      if (mockLog.length > 20) mockLog.shift();
      // the last [[mock:name]]: the request comes after the recent chat and the session
      const all = [...promptOf(messages).matchAll(/\[\[mock:([A-Za-z0-9_-]+)\]\]/g)];
      const m = all.length ? all[all.length - 1] : null;
      // no [[mock:name]] in the request: the script named _default (if any)
      const script = scripts.get(m ? m[1] : '_default');
      // the step = number of assistant turns so far
      const step = messages.filter(x => x.role === 'assistant').length;
      const turn = script ? script[step] : { text: 'モックの応答です。' };
      calls++;
      if (!turn) return { content: [{ type: 'text', text: '（台本の終わり）' }], stop: 'end_turn', stopDetails: null, usage: zero() };
      if (turn.error) throw Object.assign(new Error('mock error'), { status: turn.error });
      const content = [];
      if (turn.text) {
        // stream the text in small pieces
        for (const piece of turn.text.match(/[\s\S]{1,8}/g)) {
          await sleep(5, signal);
          onText && onText(piece);
        }
        content.push({ type: 'text', text: turn.text });
      }
      if (turn.delay) await sleep(turn.delay, signal);
      (turn.tools || []).forEach((t, i) => content.push({ type: 'tool_use', id: `toolu_mock_${calls}_${i}`, name: t.name, input: t.input }));
      const stop = turn.stop || (content.some(b => b.type === 'tool_use') ? 'tool_use' : 'end_turn');
      return { content, stop, stopDetails: stop === 'refusal' ? { type: 'refusal', category: null } : null,
        usage: { input: 100, output: 20, cacheRead: step ? 90 : 0, cacheWrite: step ? 0 : 90 } };
    },
    classify(e) {
      if (e && e.name === 'AbortError') return { code: 'aborted', retryable: false };
      if (e && e.status === 429) return { code: 'rate_limited', retryable: true };
      if (e && e.status >= 500) return { code: 'upstream', retryable: true };
      return { code: 'internal', retryable: false };
    },
  };
}

const zero = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
