// Every WebSocket message is untrusted input: check its shape before use.
// (draw.io's P2PCollab does the same: selections longer than 1000 ids or ids
// that are not strings are ignored, lists must really be arrays.)

const MAX_ID = 200;
const MAX_SEL = 1000;

const isStr = (v, max) => typeof v === 'string' && v.length <= max;
const isNum = v => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 1e8;
const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
// JSON.parse accepts any nesting, JSON.stringify (relaying) throws on very deep
// nesting. draw.io's diffs are a few levels deep.
const MAX_DEPTH = 32;
function shallow(v) {
  const stack = [[v, 0]];
  while (stack.length) {
    const [x, d] = stack.pop();
    if (x === null || typeof x !== 'object') continue;
    if (d >= MAX_DEPTH) return false;
    for (const k in x) stack.push([x[k], d + 1]);
  }
  return true;
}

export function validateMessage(m) {
  if (!isPlainObject(m) || typeof m.t !== 'string') return false;
  switch (m.t) {
    case 'op':
      // sb: base styles of the cells whose style the op changes (style merge)
      return isStr(m.id, 100) && isPlainObject(m.diff) && (m.sb === undefined || isPlainObject(m.sb)) &&
        shallow(m.diff) && (m.sb === undefined || shallow(m.sb));
    case 'snapshot':
      return Number.isInteger(m.seq) && typeof m.xml === 'string' &&
        (m.label === undefined || isStr(m.label, 60));
    case 'view':
      // visible area of a user, for "follow"
      return isStr(m.page, MAX_ID) && isNum(m.x) && isNum(m.y) && isNum(m.w) && isNum(m.h) &&
        m.w > 0 && m.h > 0;
    case 'check':
      return Number.isInteger(m.seq) && isStr(m.h, 32);
    case 'cursor':
      return m.hide === true || (isStr(m.page, MAX_ID) && isNum(m.x) && isNum(m.y));
    case 'sel':
      return isStr(m.page, MAX_ID) && Array.isArray(m.ids) && m.ids.length <= MAX_SEL &&
        m.ids.every(id => isStr(id, MAX_ID));
    default:
      return false;
  }
}

// Token bucket per connection. Normal use: cursor ~16/s, ops batched every
// 30 ms, selections; the burst covers a reconnect that resends pending ops.
export class RateLimiter {
  constructor(ratePerSec = Number(process.env.RATE_LIMIT_PER_SEC || 100), burst = Number(process.env.RATE_LIMIT_BURST || 500)) {
    this.rate = ratePerSec;
    this.burst = burst;
    this.tokens = burst;
    this.last = Date.now();
  }
  take() {
    const now = Date.now();
    this.tokens = Math.min(this.burst, this.tokens + (now - this.last) / 1000 * this.rate);
    this.last = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}
