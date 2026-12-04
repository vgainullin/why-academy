// Why Academy — maths for the reader's graphing calculator
//
// Pure functions, no DOM: LaTeX from a paper (or plain text a person types)
// becomes an expression tree, the tree becomes a function, and each line is
// classified as something to draw (a curve y = f(x), an implicit curve
// F(x, y) = 0, a parametric curve, a polar curve, a point) or a definition
// (a = 2, f(x) = x^2). Variables that nothing defines become sliders.

// ── LaTeX → plain text ───────────────────────────────────────────

const GREEK = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'varepsilon', 'zeta', 'eta', 'theta', 'vartheta', 'iota', 'kappa',
  'lambda', 'mu', 'nu', 'xi', 'pi', 'rho', 'varrho', 'sigma', 'tau', 'upsilon', 'phi', 'varphi', 'chi', 'psi', 'omega',
  'Gamma', 'Delta', 'Theta', 'Lambda', 'Xi', 'Pi', 'Sigma', 'Phi', 'Psi', 'Omega'];

const FUNCS = {
  sin: Math.sin, cos: Math.cos, tan: Math.tan,
  sec: x => 1 / Math.cos(x), csc: x => 1 / Math.sin(x), cot: x => 1 / Math.tan(x),
  arcsin: Math.asin, arccos: Math.acos, arctan: Math.atan, asin: Math.asin, acos: Math.acos, atan: Math.atan,
  sinh: Math.sinh, cosh: Math.cosh, tanh: Math.tanh, arcsinh: Math.asinh, arccosh: Math.acosh, arctanh: Math.atanh,
  exp: Math.exp, ln: Math.log, log: Math.log10, lg: Math.log10, sqrt: Math.sqrt, abs: Math.abs,
  floor: Math.floor, ceil: Math.ceil, round: Math.round, sign: Math.sign, sgn: Math.sign,
  nthroot: (x, n) => (x < 0 && Math.round(n) % 2 === 1 ? -Math.pow(-x, 1 / n) : Math.pow(x, 1 / n)),
  min: Math.min, max: Math.max, atan2: Math.atan2, mod: (a, b) => ((a % b) + b) % b,
  erf: x => {
    // Abramowitz and Stegun 7.1.26, about 1e-7.
    const t = 1 / (1 + 0.3275911 * Math.abs(x));
    const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
    return x < 0 ? -y : y;
  },
};
const CONSTS = { pi: Math.PI, e: Math.E, tau: 2 * Math.PI };

// Reads the {...} group at s[i] (or one character when there are no braces).
// Returns [inner, indexAfter].
function group(s, i) {
  while (s[i] === ' ') i++;
  if (s[i] !== '{') {
    if (s[i] === '\\') {
      const m = /^\\[a-zA-Z]+/.exec(s.slice(i));
      if (m) return [m[0], i + m[0].length];
    }
    return [s[i] ?? '', i + 1];
  }
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    if (s[j] === '{') depth++;
    else if (s[j] === '}' && --depth === 0) return [s.slice(i + 1, j), j + 1];
  }
  return [s.slice(i + 1), s.length];
}

/**
 * LaTeX (as a vision model reads it off a page) to the plain syntax that
 * parse() reads. Plain text goes through almost unchanged.
 */
export function latexToPlain(tex) {
  let s = String(tex ?? '').trim()
    .replace(/^\$+|\$+$/g, '')
    .replace(/\\begin\{[^}]*\}|\\end\{[^}]*\}/g, ' ')
    .replace(/\\(left|right|bigl|bigr|Bigl|Bigr|big|Big|bigg|Bigg)(?![a-zA-Z])(\s*\.)?/g, '')
    .replace(/\\(displaystyle|textstyle|limits|nonumber|notag)(?![a-zA-Z])/g, '')
    .replace(/\\(,|;|:|!| |quad|qquad)/g, ' ')
    .replace(/\\(mathrm|mathit|mathbf|mathsf|text|textrm|operatorname|boldsymbol|bm|mathcal)\s*\{([^{}]*)\}/g, (_, cmd, inner) => (cmd === 'operatorname' ? inner : inner.replace(/\s+/g, '')))
    .replace(/\\tag\{[^}]*\}/g, '')
    .replace(/&/g, '')
    .replace(/[.,;]\s*$/, '');

  let out = '';
  for (let i = 0; i < s.length;) {
    const c = s[i];
    if (c === '\\') {
      const m = /^\\([a-zA-Z]+|.)/.exec(s.slice(i));
      const cmd = m[1];
      i += m[0].length;
      if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac' || cmd === 'cfrac') {
        const [a, j] = group(s, i);
        const [b, k] = group(s, j);
        out += `((${latexToPlain(a)})/(${latexToPlain(b)}))`;
        i = k;
      } else if (cmd === 'sqrt') {
        let n = null;
        while (s[i] === ' ') i++;
        if (s[i] === '[') {
          const close = s.indexOf(']', i);
          n = s.slice(i + 1, close);
          i = close + 1;
        }
        const [a, j] = group(s, i);
        out += n ? `nthroot(${latexToPlain(a)},${latexToPlain(n)})` : `sqrt(${latexToPlain(a)})`;
        i = j;
      } else if (cmd === 'cdot' || cmd === 'times' || cmd === 'ast') out += '*';
      else if (cmd === 'div') out += '/';
      else if (cmd === 'approx' || cmd === 'simeq' || cmd === 'equiv' || cmd === 'propto' || cmd === 'coloneqq') out += '=';
      else if (cmd === 'lvert' || cmd === 'rvert' || cmd === 'vert' || cmd === '|') out += '|';
      else if (cmd === 'lbrace' || cmd === '{') out += '(';
      else if (cmd === 'rbrace' || cmd === '}') out += ')';
      else if (cmd === 'infty') out += 'Infinity';
      else if (cmd === '\\') out += '\n';
      else if (GREEK.includes(cmd)) out += ' ' + cmd.replace(/^var/, '') + ' ';
      else if (cmd in FUNCS) out += ' ' + cmd + ' ';
      else if (cmd === 'hbar') out += ' hbar ';
      else out += ' \\' + cmd + ' '; // the parser names it as unsupported
    } else if (c === '^') {
      const [a, j] = group(s, i + 1);
      out += `^(${latexToPlain(a)})`;
      i = j;
    } else if (c === '_') {
      // x_{0}, v_{max} → one name: x_0, v_max.
      const [a, j] = group(s, i + 1);
      const sub = latexToPlain(a).replace(/[^A-Za-z0-9]/g, '');
      out = out.replace(/\s+$/, '') + (sub ? '_' + sub : '');
      i = j;
    } else if (c === '{') {
      out += '(';
      i++;
    } else if (c === '}') {
      out += ')';
      i++;
    } else if (c === '[') {
      out += '(';
      i++;
    } else if (c === ']') {
      out += ')';
      i++;
    } else {
      out += c;
      i++;
    }
  }
  return out.replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
}

// ── Tokenizer and parser ─────────────────────────────────────────

// Longest first, so "sinh" wins over "sin" and "theta" over "the".
const NAMES = [...Object.keys(FUNCS), ...GREEK.map(g => g.replace(/^var/, '')), 'pi', 'tau', 'hbar', 'Infinity']
  .filter((n, i, a) => a.indexOf(n) === i)
  .sort((a, b) => b.length - a.length);

function tokenize(src) {
  const toks = [];
  const s = src.replace(/·|×/g, '*').replace(/−/g, '-').replace(/÷/g, '/').replace(/π/g, ' pi ').replace(/θ/g, ' theta ').replace(/\*\*/g, '^');
  for (let i = 0; i < s.length;) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    const num = /^(\d+\.?\d*|\.\d+)/.exec(s.slice(i));
    if (num) {
      toks.push({ t: 'num', v: parseFloat(num[0]) });
      i += num[0].length;
      continue;
    }
    if (/[A-Za-z]/.test(c)) {
      const run = /^[A-Za-z]+/.exec(s.slice(i))[0];
      // Desmos-style: a run of letters is known names, else single letters.
      let k = 0;
      while (k < run.length) {
        const name = NAMES.find(n => run.startsWith(n, k));
        if (name) {
          toks.push({ t: name in FUNCS ? 'fn' : 'id', v: name });
          k += name.length;
        } else {
          toks.push({ t: 'id', v: run[k] });
          k++;
        }
      }
      i += run.length;
      const sub = /^_([A-Za-z0-9]+)/.exec(s.slice(i));
      if (sub && toks.at(-1).t === 'id') {
        toks.at(-1).v += '_' + sub[1];
        i += sub[0].length;
      }
      continue;
    }
    if ('+-*/^(),=|!<>'.includes(c)) {
      toks.push({ t: c });
      i++;
      continue;
    }
    if (c === '\\') {
      const cmd = /^\\[a-zA-Z]*/.exec(s.slice(i))[0];
      throw new SyntaxError(`${cmd} is not supported yet`);
    }
    if (c === "'") { // f'(x) is not supported; keep the name readable in the error
      throw new SyntaxError('Derivatives like f′ are not supported yet');
    }
    throw new SyntaxError(`Unexpected "${c}"`);
  }
  return toks;
}

// AST nodes: { k: 'num', v } { k: 'id', v } { k: 'neg', a } { k: 'bin', op, a, b }
// { k: 'call', fn, args } { k: 'tuple', items } { k: 'eq', a, b }
class Parser {
  constructor(toks) {
    this.toks = toks;
    this.i = 0;
  }
  peek(o = 0) { return this.toks[this.i + o]; }
  next() { return this.toks[this.i++]; }
  accept(t) {
    if (this.peek()?.t === t) return this.next();
    return null;
  }
  expect(t) {
    const tok = this.next();
    if (tok?.t !== t) throw new SyntaxError(tok ? `Expected "${t}"` : `Missing "${t}"`);
    return tok;
  }
  statement() {
    const a = this.expr();
    let node = a;
    if (this.accept('=')) node = { k: 'eq', a, b: this.expr() };
    else if (this.peek()?.t === '<' || this.peek()?.t === '>') throw new SyntaxError('Inequalities are not supported yet');
    if (this.peek()) throw new SyntaxError(`Unexpected "${this.peek().v ?? this.peek().t}"`);
    return node;
  }
  expr() {
    let a = this.term();
    for (;;) {
      if (this.accept('+')) a = { k: 'bin', op: '+', a, b: this.term() };
      else if (this.accept('-')) a = { k: 'bin', op: '-', a, b: this.term() };
      else return a;
    }
  }
  // Explicit * and /, and implicit multiplication by juxtaposition.
  term() {
    let a = this.unary();
    for (;;) {
      if (this.accept('*')) a = { k: 'bin', op: '*', a, b: this.unary() };
      else if (this.accept('/')) a = { k: 'bin', op: '/', a, b: this.unary() };
      else if (this.startsFactor()) a = { k: 'bin', op: '*', a, b: this.power() };
      else return a;
    }
  }
  startsFactor() {
    const t = this.peek();
    if (!t) return false;
    if (t.t === '|') return !this.absOpen; // a closing bar ends the term
    return t.t === 'num' || t.t === 'id' || t.t === 'fn' || t.t === '(';
  }
  unary() {
    if (this.accept('-')) return { k: 'neg', a: this.unary() };
    if (this.accept('+')) return this.unary();
    return this.power();
  }
  power() {
    const base = this.postfix();
    if (this.accept('^')) return { k: 'bin', op: '^', a: base, b: this.unary() };
    return base;
  }
  postfix() {
    let a = this.atom();
    while (this.accept('!')) a = { k: 'call', fn: 'factorial', args: [a] };
    return a;
  }
  atom() {
    const t = this.next();
    if (!t) throw new SyntaxError('Unfinished expression');
    if (t.t === 'num') return { k: 'num', v: t.v };
    if (t.t === 'id') {
      // f(x) for a one-letter name: a call when the line defines or uses f as a function.
      if (this.peek()?.t === '(' && this.funcNames?.has(t.v)) {
        this.next();
        const args = this.args();
        return { k: 'call', fn: t.v, args, user: true };
      }
      return { k: 'id', v: t.v };
    }
    if (t.t === 'fn') {
      // sin^2 x means (sin x)^2.
      let exp = null;
      if (this.accept('^')) exp = this.postfix();
      let args;
      if (this.accept('(')) args = this.args();
      else args = [this.implicitArg()];
      let node = { k: 'call', fn: t.v, args };
      if (exp) node = exp.k === 'neg' && exp.a.k === 'num' && exp.a.v === 1 && /^(sin|cos|tan)$/.test(t.v)
        ? { k: 'call', fn: 'arc' + t.v, args }
        : { k: 'bin', op: '^', a: node, b: exp };
      // log_2(x): the subscript arrived as part of no name, so log base is natural log10 only.
      return node;
    }
    if (t.t === '(') {
      const first = this.expr();
      if (this.accept(',')) {
        const items = [first, this.expr()];
        while (this.accept(',')) items.push(this.expr());
        this.expect(')');
        return { k: 'tuple', items };
      }
      this.expect(')');
      return first;
    }
    if (t.t === '|') {
      const outer = this.absOpen;
      this.absOpen = true;
      const a = this.expr();
      this.absOpen = outer;
      this.expect('|');
      return { k: 'call', fn: 'abs', args: [a] };
    }
    throw new SyntaxError(`Unexpected "${t.v ?? t.t}"`);
  }
  args() {
    const args = [];
    if (this.accept(')')) return args;
    args.push(this.expr());
    while (this.accept(',')) args.push(this.expr());
    this.expect(')');
    return args;
  }
  // sin 2x → sin(2x); sin x cos x → sin(x)·cos(x).
  implicitArg() {
    let a = this.unaryNoFn();
    while (this.peek() && (this.peek().t === 'num' || this.peek().t === 'id')) a = { k: 'bin', op: '*', a, b: this.power() };
    return a;
  }
  unaryNoFn() {
    if (this.accept('-')) return { k: 'neg', a: this.unaryNoFn() };
    return this.power();
  }
}

function userFunctionNames(src) {
  // Names written as f(…) on the left of "=" in any line: "f(x) = …".
  const names = new Set();
  for (const m of src.matchAll(/(?:^|\n)\s*([A-Za-z](?:_[A-Za-z0-9]+)?)\s*\(\s*[A-Za-z_0-9,\s]*\)\s*=/g)) names.add(m[1]);
  return names;
}

export function parse(src, funcNames = new Set()) {
  const p = new Parser(tokenize(src));
  p.funcNames = funcNames;
  if (!p.peek()) return null;
  return p.statement();
}

// ── Analysis ─────────────────────────────────────────────────────

export function freeVars(node, out = new Set()) {
  if (!node) return out;
  if (node.k === 'id') {
    if (!(node.v in CONSTS) && node.v !== 'Infinity') out.add(node.v);
  } else if (node.k === 'neg') freeVars(node.a, out);
  else if (node.k === 'bin' || node.k === 'eq') {
    freeVars(node.a, out);
    freeVars(node.b, out);
  } else if (node.k === 'call') node.args.forEach(a => freeVars(a, out));
  else if (node.k === 'tuple') node.items.forEach(a => freeVars(a, out));
  return out;
}

function factorial(n) {
  if (n < 0 || !Number.isInteger(n)) return gamma(n + 1);
  let r = 1;
  for (let i = 2; i <= n && r < Infinity; i++) r *= i;
  return r;
}
function gamma(z) {
  // Lanczos, g = 7.
  if (z < 0.5) return Math.PI / (Math.sin(Math.PI * z) * gamma(1 - z));
  const c = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059,
    12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  z -= 1;
  let x = c[0];
  for (let i = 1; i < 9; i++) x += c[i] / (z + i);
  const t = z + 7.5;
  return Math.sqrt(2 * Math.PI) * Math.pow(t, z + 0.5) * Math.exp(-t) * x;
}

/**
 * Compiles a node to (env) => number. env maps names to numbers; env.$fns
 * maps user function names to compiled functions of their arguments.
 */
export function compile(node) {
  switch (node.k) {
    case 'num': return () => node.v;
    case 'id': {
      const name = node.v;
      if (name === 'Infinity') return () => Infinity;
      if (name in CONSTS) {
        const v = CONSTS[name];
        return env => (name in env ? env[name] : v);
      }
      return env => env[name] ?? NaN;
    }
    case 'neg': {
      const a = compile(node.a);
      return env => -a(env);
    }
    case 'bin': {
      const a = compile(node.a), b = compile(node.b);
      switch (node.op) {
        case '+': return env => a(env) + b(env);
        case '-': return env => a(env) - b(env);
        case '*': return env => a(env) * b(env);
        case '/': return env => a(env) / b(env);
        case '^': return env => {
          const x = a(env), y = b(env);
          // Odd roots of negatives, such as x^(1/3), are real.
          if (x < 0 && !Number.isInteger(y)) {
            const inv = 1 / y;
            if (Math.abs(inv - Math.round(inv)) < 1e-9 && Math.round(inv) % 2) return -Math.pow(-x, y);
          }
          return Math.pow(x, y);
        };
      }
      break;
    }
    case 'call': {
      const args = node.args.map(compile);
      if (node.user) return env => {
        const f = env.$fns?.[node.fn];
        return f ? f(...args.map(a => a(env))) : NaN;
      };
      if (node.fn === 'factorial') return env => factorial(args[0](env));
      const f = FUNCS[node.fn];
      if (!f) throw new SyntaxError(`Unknown function ${node.fn}`);
      if (node.fn === 'log' && args.length === 2) return env => Math.log(args[0](env)) / Math.log(args[1](env));
      return env => f(...args.map(a => a(env)));
    }
    case 'tuple': throw new SyntaxError('A point can only be drawn, not computed');
    case 'eq': throw new SyntaxError('Unexpected "="');
  }
  throw new SyntaxError('Cannot compute this');
}

// ── Plain text → TeX (for the preview under an input) ────────────

const PREC = { '+': 1, '-': 1, '*': 2, '/': 2, '^': 4 };

function idTex(v) {
  const [base, sub] = v.split('_');
  const b = GREEK.includes(base) || base === 'hbar' ? '\\' + base : base.length > 1 ? `\\mathrm{${base}}` : base;
  return sub ? `${b}_{${sub.length > 1 && !/^\d+$/.test(sub) ? `\\mathrm{${sub}}` : sub}}` : b;
}

export function toTex(node, parent = 0) {
  if (!node) return '';
  switch (node.k) {
    case 'num': return String(node.v);
    case 'id': return node.v === 'Infinity' ? '\\infty' : idTex(node.v);
    case 'neg': {
      const s = '-' + toTex(node.a, 3);
      return parent > 2 ? `\\left(${s}\\right)` : s;
    }
    case 'eq': return `${toTex(node.a)} = ${toTex(node.b)}`;
    case 'tuple': return `\\left(${node.items.map(n => toTex(n)).join(', ')}\\right)`;
    case 'call': {
      if (node.fn === 'sqrt') return `\\sqrt{${toTex(node.args[0])}}`;
      if (node.fn === 'nthroot') return `\\sqrt[${toTex(node.args[1])}]{${toTex(node.args[0])}}`;
      if (node.fn === 'abs') return `\\left|${toTex(node.args[0])}\\right|`;
      if (node.fn === 'factorial') return `${toTex(node.args[0], 5)}!`;
      if (node.fn === 'exp') return `e^{${toTex(node.args[0])}}`;
      const known = ['sin', 'cos', 'tan', 'sec', 'csc', 'cot', 'arcsin', 'arccos', 'arctan', 'sinh', 'cosh', 'tanh', 'exp', 'ln', 'log', 'min', 'max'];
      const name = node.user ? idTex(node.fn) : known.includes(node.fn) ? '\\' + node.fn : `\\operatorname{${node.fn}}`;
      return `${name}\\left(${node.args.map(a => toTex(a)).join(', ')}\\right)`;
    }
    case 'bin': {
      const p = PREC[node.op];
      let s;
      if (node.op === '/') return `\\frac{${toTex(node.a)}}{${toTex(node.b)}}`;
      if (node.op === '^') s = `${toTex(node.a, 5)}^{${toTex(node.b)}}`;
      else if (node.op === '*') {
        const l = toTex(node.a, 2), r = toTex(node.b, 2.5);
        // 2x, but 2 \cdot 3 between two numbers.
        s = /\d$/.test(l) && /^[\d.]/.test(r) ? `${l} \\cdot ${r}` : `${l} ${r}`;
      } else s = `${toTex(node.a, p)} ${node.op} ${toTex(node.b, p + 0.5)}`;
      return p < parent ? `\\left(${s}\\right)` : s;
    }
  }
  return '';
}

// ── Lines of a graph ─────────────────────────────────────────────

const AXIS_PREFERENCE = ['x', 't', 'r', 'theta', 'n', 'k', 'z', 'u', 's'];
// Names that read as "the vertical axis" on the left of "=".
const DEPENDENT = new Set(['y']);

/**
 * Analyzes every line of a graph together, because a line can define a
 * name (a = 2, f(x) = x^2) that another line uses.
 *
 * lines: array of plain-text strings.
 * Returns { items: [...], params: [names that need sliders], fns }.
 * Each item: { kind, error?, tex, ... } where kind is one of
 *   'empty', 'error', 'explicit' { f(env, x) , axis, label }, 'implicit' { F(env,x,y) },
 *   'parametric' { fx, fy, param }, 'polar' { r }, 'point' { px, py }, 'const' { name, value }, 'func' { name }.
 */
export function analyze(lines, axes = {}) {
  const src = lines.join('\n');
  const funcNames = userFunctionNames(src);
  const parsed = lines.map(line => {
    try {
      const node = parse(line, funcNames);
      return { node, tex: node ? toTex(node) : '' };
    } catch (e) {
      return { error: e.message };
    }
  });

  // Definitions first.
  const consts = {}; // name → value expression
  const fns = {}; // name → { params, body }
  for (const p of parsed) {
    const n = p.node;
    if (!n || n.k !== 'eq') continue;
    if (n.a.k === 'call' && n.a.user && n.a.args.every(a => a.k === 'id')) {
      fns[n.a.fn] = { params: n.a.args.map(a => a.v), body: n.b };
      p.def = 'func';
    } else if (n.a.k === 'id' && !DEPENDENT.has(n.a.v) && n.a.v !== 'x' && freeVars(n.b).size === 0 && n.b.k !== 'tuple') {
      consts[n.a.v] = n.b;
      p.def = 'const';
    }
  }
  const compiledFns = {};
  for (const [name, { params, body }] of Object.entries(fns)) {
    try {
      const f = compile(body);
      compiledFns[name] = { params, f };
    } catch (e) {
      for (const p of parsed) if (p.def === 'func' && p.node.a.fn === name) p.error = e.message;
    }
  }

  const used = new Set();
  const items = parsed.map((p, i) => {
    if (p.error) return { kind: 'error', error: p.error };
    const n = p.node;
    if (!n) return { kind: 'empty' };
    try {
      return classify(p, n, fns, consts, used, axes[i]);
    } catch (e) {
      return { kind: 'error', error: e.message, tex: p.tex };
    }
  });

  const params = [...used].filter(v => !(v in consts) && !(v in CONSTS)).sort();
  const constValues = {};
  for (const [name, node] of Object.entries(consts)) {
    try {
      constValues[name] = compile(node)({});
    } catch { /* shown on its line */ }
  }
  return { items, params, consts: constValues, fns: compiledFns };
}

function vars(node, fns, bound = []) {
  const out = freeVars(node);
  for (const b of bound) out.delete(b);
  // Free names inside the bodies of the user functions this node calls.
  const walk = n => {
    if (!n) return;
    if (n.k === 'call' && n.user && fns[n.fn]) {
      const inner = freeVars(fns[n.fn].body);
      for (const p of fns[n.fn].params) inner.delete(p);
      inner.forEach(v => out.add(v));
    }
    for (const c of [n.a, n.b, ...(n.args || []), ...(n.items || [])]) walk(c);
  };
  walk(node);
  return out;
}

// Names under a power, inside a function or in a denominator: in E = ½mv²
// the curve worth drawing is over v, not m.
function nonlinear(node, out = new Set(), inside = false) {
  if (!node) return out;
  if (node.k === 'id') {
    if (inside) out.add(node.v);
  } else if (node.k === 'bin') {
    nonlinear(node.a, out, inside || node.op === '^');
    nonlinear(node.b, out, inside || node.op === '^' || node.op === '/');
  } else if (node.k === 'neg') nonlinear(node.a, out, inside);
  else if (node.k === 'call') node.args.forEach(a => nonlinear(a, out, true));
  return out;
}

function pickAxis(names, wanted, node) {
  if (wanted && names.has(wanted)) return wanted;
  for (const a of AXIS_PREFERENCE) if (names.has(a)) return a;
  const sorted = [...names].sort();
  const curved = node ? nonlinear(node) : new Set();
  return sorted.find(v => curved.has(v)) || sorted[0] || 'x';
}

function classify(p, n, fns, consts, used, wanted) {
  const note = names => names.forEach(v => used.add(v));
  const tex = p.tex;

  if (p.def === 'const') return { kind: 'const', name: n.a.v, tex };
  if (p.def === 'func') {
    const { params, body } = fns[n.a.fn];
    const inner = vars(body, fns, params);
    note(inner);
    if (params.length !== 1) return { kind: 'func', name: n.a.fn, tex };
    return { kind: 'explicit', axis: params[0], label: n.a.fn, f: compile(body), tex, inner };
  }

  if (n.k === 'tuple') {
    if (n.items.length !== 2) throw new SyntaxError('A point needs two coordinates');
    const all = vars(n, fns);
    const [fx, fy] = n.items.map(compile);
    if (all.has('t')) {
      all.delete('t');
      note(all);
      return { kind: 'parametric', param: 't', fx, fy, tex };
    }
    note(all);
    return { kind: 'point', fx, fy, tex };
  }

  if (n.k === 'eq') {
    const left = vars(n.a, fns), right = vars(n.b, fns);
    // y = f(x), or E = m c^2 from a paper: one name on the left, not used on the right.
    if (n.a.k === 'id' && !right.has(n.a.v) && n.a.v !== 'x') {
      if (n.a.v === 'r' && right.has('theta')) {
        right.delete('theta');
        note(right);
        return { kind: 'polar', r: compile(n.b), tex };
      }
      const choices = [...right];
      const axis = n.a.v === 'y' ? 'x' : pickAxis(right, wanted, n.b);
      right.delete(axis);
      note(right);
      return { kind: 'explicit', axis, choices: n.a.v === 'y' ? [] : choices, label: n.a.v, f: compile(n.b), tex };
    }
    // x = g(y): drawn sideways.
    if (n.a.k === 'id' && n.a.v === 'x' && !right.has('x')) {
      right.delete('y');
      note(right);
      return { kind: 'explicit', axis: 'y', label: 'x', sideways: true, f: compile(n.b), tex };
    }
    // Anything else is F(x, y) = 0.
    const all = new Set([...left, ...right]);
    if (!all.has('x') && !all.has('y')) throw new SyntaxError('Nothing to draw: use x or y');
    all.delete('x');
    all.delete('y');
    note(all);
    const a = compile(n.a), b = compile(n.b);
    return { kind: 'implicit', F: env => a(env) - b(env), tex };
  }

  // A bare expression: y = it.
  const names = vars(n, fns);
  if (freeVars(n).size === 0) {
    note(names);
    return { kind: 'value', f: compile(n), tex };
  }
  const choices = [...names];
  const axis = pickAxis(names, wanted, n);
  names.delete(axis);
  note(names);
  return { kind: 'explicit', axis, choices, label: 'y', f: compile(n), tex };
}

/** A node as plain text with only the parentheses it needs: 1/2 m v^2. */
export function toPlain(node, parent = 0) {
  switch (node.k) {
    case 'num': return String(node.v);
    case 'id': return node.v;
    case 'neg': {
      const s = '-' + toPlain(node.a, 3);
      return parent > 2 ? `(${s})` : s;
    }
    case 'eq': return `${toPlain(node.a)} = ${toPlain(node.b)}`;
    case 'tuple': return `(${node.items.map(n => toPlain(n)).join(', ')})`;
    case 'call':
      if (node.fn === 'abs') return `|${toPlain(node.args[0])}|`;
      if (node.fn === 'factorial') return `${toPlain(node.args[0], 5)}!`;
      return `${node.fn}(${node.args.map(a => toPlain(a)).join(', ')})`;
    case 'bin': {
      const p = PREC[node.op];
      let s;
      if (node.op === '^') {
        const exp = toPlain(node.b, 0);
        s = `${toPlain(node.a, 5)}^${/^[\w.]+$/.test(exp) ? exp : `(${exp})`}`;
      } else if (node.op === '*') {
        const l = toPlain(node.a, 2), r = toPlain(node.b, 2.5);
        // 2x and m v, but 2*3, and x*2 (x2 would read as one name).
        s = /^[\d.]/.test(r) ? `${l}*${r}` : /^[A-Za-z]/.test(r) && !/^[\d.]+$/.test(l) ? `${l} ${r}` : `${l}${r}`;
      } else if (node.op === '/') s = `${toPlain(node.a, 2)}/${toPlain(node.b, 3)}`;
      else s = `${toPlain(node.a, p)} ${node.op} ${toPlain(node.b, p + 0.5)}`;
      return p < parent ? `(${s})` : s;
    }
  }
  return '';
}

/**
 * Turns a paper's equation (LaTeX, possibly several lines) into the plain
 * lines a graph starts with.
 */
export function linesFromLatex(tex) {
  const lines = latexToPlain(tex).split('\n').map(l => l.trim()).filter(Boolean)
    // A chain a = b = c keeps its last two parts.
    .map(l => l.split('=').length > 2 ? l.split('=').slice(-2).join('=') : l);
  const funcNames = userFunctionNames(lines.join('\n'));
  return lines.map(l => {
    try {
      const node = parse(l, funcNames);
      return node ? toPlain(node) : l;
    } catch {
      return l; // shown with its error, for the reader to fix
    }
  });
}

// ── Axes ─────────────────────────────────────────────────────────

/** A tick step of 1, 2 or 5 × 10^k giving about `target` ticks across span. */
export function niceStep(span, target = 8) {
  const raw = span / target;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const r = raw / mag;
  return (r < 1.5 ? 1 : r < 3.5 ? 2 : r < 7.5 ? 5 : 10) * mag;
}

export function formatTick(v, step) {
  if (Math.abs(v) < step / 1e6) return '0';
  const a = Math.abs(v);
  if (a >= 1e5 || a < 1e-4) return v.toExponential(Math.max(0, -Math.floor(Math.log10(step)) + Math.floor(Math.log10(a)))).replace('e+', 'e');
  const digits = Math.max(0, -Math.floor(Math.log10(step) + 1e-9));
  return v.toFixed(digits).replace('-', '−');
}

/**
 * A y range that shows the interesting part of the curves over [x0, x1]:
 * robust to poles (it ignores the extreme tenth on each side).
 */
export function fitY(samples, fallback) {
  const ys = samples.filter(Number.isFinite).sort((a, b) => a - b);
  if (ys.length < 4) return fallback;
  const lo = ys[Math.floor(ys.length * 0.05)], hi = ys[Math.ceil(ys.length * 0.95) - 1];
  if (hi - lo < 1e-9) return [lo - 1, hi + 1];
  const pad = (hi - lo) * 0.15;
  return [lo - pad, hi + pad];
}

