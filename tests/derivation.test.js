import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { validateItem } from '../worker/vault.js';
import {
  equationLabel,
  labelBand,
  eqName,
  eqRef,
  refreshEq,
  newDerivation,
  cleanStepLatex,
  moveStep,
} from '../lib/vault/derivation.js';

const DOC = 'b'.repeat(64);
const item = (kind, data, extra = {}) => ({ id: 'item' + Math.random().toString(36).slice(2, 10), kind, updatedAt: 1000, deleted: false, data, ...extra });
const region = (data = {}) => ({ id: 'region123', kind: 'anno', data: { docId: DOC, page: 3, type: 'region', rects: [[0.2, 0.4, 0.5, 0.05]], quote: '', color: '#2563eb', ...data } });

describe('equationLabel', () => {
  test('reads the number printed at the right margin', () => {
    assert.equal(equationLabel('Attention(Q, K, V) = softmax( QK T √ d k )V (1)'), '(1)');
    assert.equal(equationLabel('E = mc 2 ( 3.4a )'), '(3.4a)');
    assert.equal(equationLabel('x (A.1)'), '(A.1)');
  });
  test('takes the last number on the line, not math in parentheses', () => {
    assert.equal(equationLabel('f(x) = (2) + g(y) (12)'), '(12)');
    assert.equal(equationLabel('f(x) = (a + b)'), '');
    assert.equal(equationLabel(''), '');
    assert.equal(equationLabel(undefined), '');
  });
  test('the label band runs to the right edge of the page', () => {
    assert.deepEqual(labelBand([0.2, 0.4, 0.5, 0.05]), [0.2, 0.4, 0.8, 0.05]);
  });
});

describe('derivation items', () => {
  test('a new derivation targets the tag and copies its label and LaTeX', () => {
    const d = newDerivation(DOC, region({ label: '(4)', latex: 'v = \\sqrt{2E/m}' }));
    assert.equal(d.title, 'Derive Eq. (4)');
    assert.deepEqual(d.target, { annoId: 'region123', label: '(4)', latex: 'v = \\sqrt{2E/m}' });
    assert.deepEqual(d.from, []);
    assert.ok(validateItem(item('derivation', d)).item);
  });

  test('an untagged equation is named by its page', () => {
    const d = newDerivation(DOC, region());
    assert.equal(d.title, 'Derive the equation on p. 3');
    assert.equal(eqName(d.target, 3), 'Equation on p. 3');
    assert.equal(eqName({ label: '(2)' }), 'Eq. (2)');
  });

  test('copies catch up with their tags', () => {
    const eq = eqRef(region());
    assert.deepEqual(refreshEq(eq, region({ latex: 'x = 1', label: '(9)' })), { annoId: 'region123', latex: 'x = 1', label: '(9)' });
    assert.equal(refreshEq({ ...eq, latex: 'x = 1' }, region({ latex: 'x = 1' })), null);
    assert.equal(refreshEq(eq, null), null);
    assert.equal(refreshEq(eq, { ...region(), deleted: true }), null);
  });

  test('the worker validates steps and rejects unknown authors', () => {
    const d = { ...newDerivation(DOC, region()), steps: [{ id: 'step000001', latex: 'x = 1', by: 'me' }] };
    assert.ok(validateItem(item('derivation', d)).item);
    assert.ok(validateItem(item('derivation', { ...d, steps: [{ id: 'step000001', latex: 'x', by: 'robot' }] })).error);
    assert.ok(validateItem(item('derivation', { ...d, docId: 'nope' })).error);
    assert.ok(validateItem(item('derivation', { ...d, status: 'checked' })).error);
  });

  test('a region keeps its equation number', () => {
    const { item: out } = validateItem(item('anno', region({ label: '(12)' }).data));
    assert.equal(out.data.label, '(12)');
    assert.ok(validateItem(item('anno', region({ label: 'x'.repeat(33) }).data)).error);
  });
});

describe('steps', () => {
  test('typed LaTeX loses its delimiters', () => {
    assert.equal(cleanStepLatex('  $$x = 1$$ '), 'x = 1');
    assert.equal(cleanStepLatex('$x$'), 'x');
    assert.equal(cleanStepLatex('\\[ a = b \\]'), 'a = b');
    assert.equal(cleanStepLatex('\\begin{equation} a = b \\end{equation}'), 'a = b');
  });
  test('steps move up and down within the list', () => {
    const s = ['a', 'b', 'c'];
    assert.deepEqual(moveStep(s, 1, -1), ['b', 'a', 'c']);
    assert.deepEqual(moveStep(s, 2, 1), s);
    assert.deepEqual(moveStep(s, 0, -1), s);
    assert.deepEqual(s, ['a', 'b', 'c']);
  });
});
