import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { latexToPlain, linesFromLatex, parse, compile, analyze, toTex, niceStep, formatTick, fitY } from '../lib/vault/plot-core.js';

const val = (src, env = {}) => compile(parse(src))(env);
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≉ ${b}`);

describe('plot-core parse and compile', () => {
  test('precedence, implicit multiplication and powers', () => {
    near(val('2x+1', { x: 3 }), 7);
    near(val('-x^2', { x: 3 }), -9);
    near(val('2^-1'), 0.5);
    near(val('x(x+1)', { x: 2 }), 6);
    near(val('xy', { x: 2, y: 5 }), 10);
    near(val('2 pi'), 2 * Math.PI);
    near(val('3!'), 6);
  });
  test('functions with and without parentheses', () => {
    near(val('sin x cos x', { x: 0.3 }), Math.sin(0.3) * Math.cos(0.3));
    near(val('sin 2x', { x: 0.3 }), Math.sin(0.6));
    near(val('sin^2 x + cos^2 x', { x: 1.1 }), 1);
    near(val('ln(e^2)'), 2);
    near(val('|x - 3|', { x: 1 }), 2);
    near(val('2|x|+|y|', { x: -1, y: -2 }), 4);
    near(val('x^(1/3)', { x: -8 }), -2);
    near(val('theta_0 + x_max', { theta_0: 1, x_max: 2 }), 3);
  });
  test('errors are readable', () => {
    assert.throws(() => parse('x <'), /not supported/);
    assert.throws(() => parse('(x+1'), /Missing/);
    assert.throws(() => parse('\\sum x'), /\\sum is not supported/);
  });
});

describe('plot-core LaTeX from papers', () => {
  test('fractions, roots, subscripts and Greek', () => {
    assert.equal(latexToPlain('\\frac{1}{2}m v^{2}'), '((1)/(2))m v^(2)');
    near(val(latexToPlain('\\frac{1}{\\sqrt{2\\pi}\\sigma} e^{-\\frac{(x-\\mu)^2}{2\\sigma^2}}'), { x: 0, mu: 0, sigma: 1 }), 1 / Math.sqrt(2 * Math.PI));
    near(val(latexToPlain('\\sqrt[3]{x}'), { x: 27 }), 3);
    near(val(latexToPlain('\\left( x_{0} \\cdot \\alpha \\right)'), { x_0: 2, alpha: 3 }), 6);
    near(val(latexToPlain('\\sin^{-1} x'), { x: 1 }), Math.PI / 2);
    near(val(latexToPlain('\\left| x \\right|'), { x: -4 }), 4);
  });
  test('an equation becomes a curve over the variable a paper uses', () => {
    const [line] = linesFromLatex('E = \\frac{1}{2} m v^2');
    const g = analyze([line]);
    assert.equal(g.items[0].kind, 'explicit');
    assert.equal(g.items[0].axis, 'v');
    assert.deepEqual(g.params, ['m']);
    near(g.items[0].f({ v: 2, m: 3 }), 6);
  });
  test('the axis can be chosen', () => {
    const g = analyze(['E = 1/2 m v^2'], { 0: 'm' });
    assert.equal(g.items[0].axis, 'm');
    assert.deepEqual(g.params, ['v']);
  });
  test('a chain keeps its last step', () => {
    assert.equal(linesFromLatex('f(x) = (x+1)^2 = x^2 + 1')[0].trim(), '(x + 1)^2 = x^2 + 1');
    assert.equal(linesFromLatex('a = b = c')[0].trim(), 'b = c');
  });
});

describe('plot-core graphs', () => {
  test('kinds of lines', () => {
    const g = analyze(['y = a x^2', 'a = 2', 'x^2 + y^2 = 4', '(cos t, sin t)', '(1, 2)', 'r = theta', 'f(x) = x + b', 'f(2)', 'x = y^2', '']);
    assert.deepEqual(g.items.map(i => i.kind), ['explicit', 'const', 'implicit', 'parametric', 'point', 'polar', 'explicit', 'value', 'explicit', 'empty']);
    assert.deepEqual(g.params, ['b']);
    assert.equal(g.consts.a, 2);
    assert.equal(g.items[8].sideways, true);
  });
  test('user functions are called', () => {
    const g = analyze(['f(x) = x^2', 'y = f(x + 1)']);
    const env = { x: 2, $fns: { f: x => g.fns.f.f({ x }) } };
    near(g.items[1].f(env), 9);
  });
  test('y = a is a horizontal line with a slider', () => {
    const g = analyze(['y = a']);
    assert.equal(g.items[0].axis, 'x');
    assert.deepEqual(g.params, ['a']);
  });
});

describe('plot-core preview and axes', () => {
  test('toTex', () => {
    assert.equal(toTex(parse('(x+1)/2')), '\\frac{x + 1}{2}');
    assert.equal(toTex(parse('sqrt(x) theta_0')), '\\sqrt{x} \\theta_{0}');
    assert.equal(toTex(parse('2*3')), '2 \\cdot 3');
  });
  test('ticks', () => {
    assert.equal(niceStep(20), 2);
    assert.equal(niceStep(1), 0.1);
    assert.equal(formatTick(0.30000000000000004, 0.1), '0.3');
    assert.equal(formatTick(-2, 1), '−2');
    assert.deepEqual(fitY([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 1e9], [-1, 1]).map(Math.round), [-1, 22]);
  });
});

describe('plot-core plain text for the inputs', () => {
  test('equations from papers read cleanly and mean the same', async () => {
    const { toPlain } = await import('../lib/vault/plot-core.js');
    assert.deepEqual(linesFromLatex('E = \\frac{1}{2} m v^{2}'), ['E = 1/2 m v^2']);
    assert.deepEqual(linesFromLatex('y = \\frac{a+b}{c-d} \\sin(2x)^{-1}'), ['y = (a + b)/(c - d) sin(2x)^(-1)']);
    for (const src of ['x^2/(x-1)', '-x^2', '2^(x+1)', 'a/b/c', '(a-b)-(c-d)', '2*3x', 'x_0 y', 'sin(x)^2', '|x - 1| 2', '(-x)^2', 'e^(-x^2/2)']) {
      const env = { x: 1.7, a: 2, b: 3, c: 5, d: 7, x_0: 1.1, y: 0.4 };
      near(compile(parse(toPlain(parse(src))))(env), compile(parse(src))(env));
    }
  });
});
