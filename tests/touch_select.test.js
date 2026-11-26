import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nearestWord, moveEnd } from '../lib/vault/touch-select.js';

// Two lines of three words, 10 px high, 20 px apart.
const words = [0, 1].flatMap(line => [0, 1, 2].map(i => ({ x: i * 50, y: line * 20, w: 40, h: 10 })));

test('nearestWord picks the word under or beside the finger', () => {
  assert.equal(nearestWord(words, 55, 5), 1);
  assert.equal(nearestWord(words, 45, 5), 0); // the gap: the closer word
  assert.equal(nearestWord(words, 300, 25), 5); // past the line end: its last word
  assert.equal(nearestWord(words, 5, 16), 3); // nearer the second line
});

test('nearestWord prefers the finger line over a closer word above', () => {
  // On line 2's band, far right of line 2's last word, still line 2.
  assert.equal(nearestWord(words, 200, 22), 5);
});

test('nearestWord gives null out of reach', () => {
  assert.equal(nearestWord(words, 500, 500, 24), null);
  assert.equal(nearestWord([], 0, 0), null);
});

test('moveEnd swaps the ends when they cross', () => {
  assert.deepEqual(moveEnd({ a: 2, b: 4 }, 'end', 5), { a: 2, b: 5, end: 'end' });
  assert.deepEqual(moveEnd({ a: 2, b: 4 }, 'end', 1), { a: 1, b: 2, end: 'start' });
  assert.deepEqual(moveEnd({ a: 2, b: 4 }, 'start', 5), { a: 4, b: 5, end: 'end' });
  assert.deepEqual(moveEnd({ a: 2, b: 4 }, 'start', 3), { a: 3, b: 4, end: 'start' });
});
