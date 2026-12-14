// Tools the model can call, and the checks on what it sends. The server
// never parses the diagram: it only checks the tool arguments (JSON and
// strings). The browser checks again before anything reaches the editor.
import { getShape, searchShapes } from './shapes.mjs';

export const MAX_OPS_PER_CALL = 60;
export const MAX_OPS_PER_RUN = 400;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const STYLE_KEY = /^[A-Za-z][A-Za-z0-9_.]{0,40}$/;
// values: no markup, quotes or style separators, no script or data URLs
const STYLE_VALUE = /^[^<>"'`;=\\]{0,400}$/;
export const BAD_URL = /(?:javascript|vbscript|data)\s*:/i;
// Style keys that load or link something. "image" is allowed only from the
// catalog (draw.io's own img/lib folder), never written by the model.
const FORBIDDEN_KEYS = new Set(['link', 'linkTarget', 'editableCssRules', 'imageBackground', 'fillImage']);
const LIB_IMAGE = /^img\/lib\/[A-Za-z0-9_/.-]+\.svg$/;
// Labels are plain text (the browser escapes them for HTML labels). Refused:
// a tag with attributes, a closing tag, a comment, and elements that load or
// run something or link away. A bare word in angle brackets ("List<String>")
// is fine.
const LABEL_BAD = /<\s*[a-z][\w:-]*\s+[^<>]*[=/]|<\s*\/\s*[a-z]|<!--|<!\[CDATA\[|<\s*(?:script|iframe|frame|object|embed|foreignObject|svg|math|img|image|video|audio|source|style|link|meta|base|a|form|input|button|textarea|template)\b|\bon[a-z]+\s*=|\bjavascript:|\bvbscript:|data:text\/html|srcdoc/i;

export const TOOLS = [
  {
    name: 'search_shapes',
    description:
      'Search the draw.io shape catalog (AWS, Azure, GCP, Cisco, Kubernetes, network, flowchart, UML, BPMN, basic shapes) ' +
      'by English keywords, e.g. "aws ec2", "application load balancer", "azure virtual machine", "flowchart decision". ' +
      'Returns shape names to use as the "shape" of an add operation, with their default size. ' +
      'Search before using a shape name you have not seen in a search result or in the diagram.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'English keywords' },
        limit: { type: 'integer', description: 'Max results (default 10, max 25)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'edit_cells',
    description:
      'Propose changes to the current page. Nothing is applied until the user approves the whole proposal. ' +
      'Operations run in order; later operations may refer to ids added earlier. ' +
      'add: a new vertex (type "vertex", needs x, y and either shape or style) or edge (type "edge", needs source and target); ' +
      'give it a new id like "n1", "n2". ' +
      'update: change only the given fields of an existing cell (label, geometry, parent, style keys via style_set / style_unset). ' +
      'delete: remove a cell, its children and the edges connected to it. ' +
      `At most ${MAX_OPS_PER_CALL} operations per call: split large diagrams into several calls.`,
    input_schema: {
      type: 'object',
      properties: {
        ops: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['add', 'update', 'delete'] },
              id: { type: 'string', description: 'Existing id (c1, c2, ...) or new id (n1, n2, ...)' },
              type: { type: 'string', enum: ['vertex', 'edge'], description: 'add only' },
              parent: { type: 'string', description: 'Container id; x / y are then relative to the container' },
              shape: { type: 'string', description: 'Catalog name from search_shapes, e.g. "aws4/ec2" (add only)' },
              style: { type: 'string', description: 'draw.io style "key=value;..." (add only; extra keys on top of shape)' },
              style_set: { type: 'object', description: 'update only: style keys to set, e.g. {"fillColor": "#dae8fc"}',
                additionalProperties: { type: 'string' } },
              style_unset: { type: 'array', items: { type: 'string' }, description: 'update only: style keys to remove' },
              label: { type: 'string', description: 'Plain text; use \\n for a line break' },
              x: { type: 'number' }, y: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' },
              source: { type: 'string', description: 'edge: id of the start cell' },
              target: { type: 'string', description: 'edge: id of the end cell' },
            },
            required: ['op', 'id'],
          },
        },
      },
      required: ['ops'],
    },
  },
];

export function parseStyle(s) {
  const out = [];
  for (const tok of String(s || '').split(';')) {
    if (!tok) continue;
    const i = tok.indexOf('=');
    out.push(i < 0 ? [tok, null] : [tok.slice(0, i), tok.slice(i + 1)]);
  }
  return out;
}

const stringifyStyle = list => list.map(([k, v]) => (v === null ? k : k + '=' + v)).join(';') + (list.length ? ';' : '');

// Returns an error text, or null when the style may be used.
function checkStyleEntry(k, v, fromCatalog) {
  if (!STYLE_KEY.test(k)) return `invalid style key "${String(k).slice(0, 40)}"`;
  if (FORBIDDEN_KEYS.has(k)) return `style key "${k}" is not allowed`;
  if (v === null) return null;
  if (typeof v !== 'string') return `style value of "${k}" must be a string`;
  if (k === 'image') return fromCatalog && LIB_IMAGE.test(v) ? null : 'style key "image" is not allowed (use a catalog shape)';
  // catalog styles carry connection points like points=[[0,0,0],...]
  if (fromCatalog && k === 'points') return /^[\d.,[\]\s-]{0,2000}$/.test(v) ? null : 'invalid points';
  if (!STYLE_VALUE.test(v) || BAD_URL.test(v)) return `style value of "${k}" is not allowed`;
  return null;
}

function checkStyle(style, fromCatalog = false) {
  if (typeof style !== 'string' || style.length > 2000) return 'style must be a string of at most 2000 characters';
  for (const [k, v] of parseStyle(style)) {
    const e = checkStyleEntry(k, v, fromCatalog);
    if (e) return e;
  }
  return null;
}

// "base" (from the catalog) with the model's extra keys on top.
function mergeStyles(base, extra) {
  const list = parseStyle(base);
  const idx = new Map(list.map((e, i) => [e[0], i]));
  for (const [k, v] of parseStyle(extra)) {
    if (idx.has(k)) list[idx.get(k)] = [k, v];
    else { idx.set(k, list.length); list.push([k, v]); }
  }
  return stringifyStyle(list);
}

const num = v => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 1e5;

/**
 * Checks one edit_cells call. `known` = ids that exist (diagram + earlier
 * adds), with their kind ('v' / 'e'); it is updated for accepted calls.
 * Returns { ops } (normalized: catalog shapes expanded into styles) or
 * { errors: [...] }; a call with any error is rejected as a whole.
 */
export function checkEditCells(input, known, totalSoFar = 0) {
  const errors = [];
  const ops = input && Array.isArray(input.ops) ? input.ops : null;
  if (!ops || !ops.length) return { errors: ['"ops" must be a non-empty array'] };
  if (ops.length > MAX_OPS_PER_CALL) return { errors: [`at most ${MAX_OPS_PER_CALL} operations per call, got ${ops.length}: split them`] };
  if (totalSoFar + ops.length > MAX_OPS_PER_RUN) return { errors: [`a proposal may have at most ${MAX_OPS_PER_RUN} operations`] };
  const ids = new Map(known);
  const out = [];
  ops.forEach((o, i) => {
    const at = `ops[${i}]`;
    const err = m => errors.push(`${at}: ${m}`);
    if (!o || typeof o !== 'object' || Array.isArray(o)) return err('must be an object');
    if (!['add', 'update', 'delete'].includes(o.op)) return err('op must be add, update or delete');
    if (typeof o.id !== 'string' || !ID.test(o.id)) return err('id must match [A-Za-z0-9_-]{1,64}');
    for (const k of ['x', 'y', 'w', 'h']) if (o[k] !== undefined && !num(o[k])) return err(`${k} must be a finite number`);
    for (const k of ['w', 'h']) if (o[k] !== undefined && o[k] <= 0) return err(`${k} must be positive`);
    if (o.label !== undefined) {
      if (typeof o.label !== 'string' || o.label.length > 2000) return err('label must be a string of at most 2000 characters');
      if (LABEL_BAD.test(o.label)) return err('label contains markup or script, which is not allowed (labels are plain text)');
    }
    if (o.parent !== undefined && o.parent !== null) {
      if (typeof o.parent !== 'string' || !ids.has(o.parent)) return err(`unknown parent "${o.parent}"`);
      if (ids.get(o.parent) !== 'v') return err('parent must be a vertex (container)');
      if (o.parent === o.id) return err('a cell cannot be its own parent');
    }
    const n = { op: o.op, id: o.id };
    for (const k of ['label', 'x', 'y', 'w', 'h', 'parent']) if (o[k] !== undefined && o[k] !== null) n[k] = o[k];
    // some models (gpt-oss) send the two characters \ and n for a line break: make it one
    if (typeof n.label === 'string') n.label = n.label.replace(/\\n/g, '\n');

    if (o.op === 'add') {
      if (ids.has(o.id)) return err(`id "${o.id}" already exists: use a new id like "n1"`);
      const type = o.type || (o.source || o.target ? 'edge' : 'vertex');
      if (type !== 'vertex' && type !== 'edge') return err('type must be vertex or edge');
      let style = '';
      if (o.shape !== undefined) {
        const s = getShape(o.shape);
        if (!s) {
          const hint = searchShapes(String(o.shape).replace(/[/_]/g, ' '), 5).map(x => x.name);
          return err(`unknown shape "${String(o.shape).slice(0, 80)}"` + (hint.length ? ` (did you mean: ${hint.join(', ')})` : ''));
        }
        style = s.style;
        if (n.w === undefined && s.w) n.w = s.w;
        if (n.h === undefined && s.h) n.h = s.h;
      }
      if (o.style !== undefined) {
        const e = checkStyle(o.style);
        if (e) return err(e);
        style = style ? mergeStyles(style, o.style) : o.style;
      }
      if (style) {
        const e = checkStyle(style, true);
        if (e) return err(e);
      }
      n.type = type;
      n.style = style;
      if (type === 'vertex') {
        if (!num(o.x) || !num(o.y)) return err('a new vertex needs x and y');
        if (!style) return err('a new vertex needs a shape or a style');
        if (n.w === undefined) n.w = 120;
        if (n.h === undefined) n.h = 60;
      } else {
        for (const end of ['source', 'target']) {
          if (typeof o[end] !== 'string' || !ids.has(o[end])) return err(`edge ${end} "${o[end]}" does not exist`);
          if (ids.get(o[end]) !== 'v') return err(`edge ${end} must be a vertex`);
          n[end] = o[end];
        }
      }
      ids.set(o.id, type === 'edge' ? 'e' : 'v');
    } else {
      if (!ids.has(o.id)) return err(`unknown id "${o.id}"`);
      if (o.op === 'delete') {
        ids.delete(o.id);
      } else {
        if (o.shape !== undefined || o.style !== undefined || o.type !== undefined) {
          return err('update changes style keys with style_set / style_unset, not shape / style / type');
        }
        // models given the simpler schema (Gemini) write "key=value;key=value;"
        if (typeof o.style_set === 'string') {
          o.style_set = Object.fromEntries(parseStyle(o.style_set).filter(([, v]) => v !== null));
        }
        if (o.style_set !== undefined) {
          if (!o.style_set || typeof o.style_set !== 'object' || Array.isArray(o.style_set)) return err('style_set must be an object');
          const entries = Object.entries(o.style_set);
          if (entries.length > 40) return err('style_set has too many keys');
          for (const [k, v] of entries) {
            const e = checkStyleEntry(k, typeof v === 'number' ? String(v) : v, false);
            if (e) return err(e);
          }
          n.style_set = Object.fromEntries(entries.map(([k, v]) => [k, String(v)]));
        }
        if (o.style_unset !== undefined) {
          if (!Array.isArray(o.style_unset) || o.style_unset.length > 40 ||
              o.style_unset.some(k => typeof k !== 'string' || !STYLE_KEY.test(k))) return err('style_unset must be a list of style keys');
          n.style_unset = o.style_unset.slice();
        }
        for (const end of ['source', 'target']) {
          if (o[end] === undefined) continue;
          if (ids.get(o.id) !== 'e') return err(`${end} can only be changed on an edge`);
          if (typeof o[end] !== 'string' || ids.get(o[end]) !== 'v') return err(`edge ${end} "${o[end]}" is not a vertex`);
          n[end] = o[end];
        }
        if (Object.keys(n).length === 2) return err('update without any change');
      }
    }
    out.push(n);
  });
  if (errors.length) return { errors: errors.slice(0, 20) };
  known.clear();
  for (const [k, v] of ids) known.set(k, v);
  return { ops: out };
}

// Tool definitions for models that accept only a subset of JSON Schema
// (Gemini: no free-form maps, i.e. no additionalProperties): such a map
// becomes a "key=value;" string, which checkEditCells reads back.
export function simplifyToolSchemas(tools) {
  const fix = schema => {
    if (!schema || typeof schema !== 'object') return schema;
    if (Array.isArray(schema)) return schema.map(fix);
    if (schema.type === 'object' && schema.additionalProperties && !schema.properties) {
      return { type: 'string', description: (schema.description ? schema.description + ' ' : '') +
        'Write it as "key=value;key=value;", e.g. "fillColor=#dae8fc;strokeWidth=2;".' };
    }
    const out = {};
    for (const [k, v] of Object.entries(schema)) if (k !== 'additionalProperties') out[k] = fix(v);
    return out;
  };
  return tools.map(t => ({ ...t, input_schema: fix(t.input_schema) }));
}

