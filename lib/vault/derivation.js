// Why Academy — derivations in the reader
//
// Pure functions for equation tags and derivation items, shared by the
// reader and the tests. Item shapes must stay in sync with worker/vault.js.
//
// An equation tag is a region anno with
//   label  the number the paper prints beside it, e.g. "(12)" or "(3.4a)"
//   latex  read by the vision model (already there for regions)
//
// derivation  data {
//   docId, title,
//   target: Eq,          the equation being derived
//   from:   [Eq],        equations it starts from
//   steps:  [{ id, latex, note?, by: 'me' | 'llm' | 'paper' }],  in order
//   status: 'open' | 'done',
// }
// Eq = { annoId?, label?, latex? }. Label and LaTeX are copied from the tag,
// so a derivation still reads when its paper or tag is deleted, and can later
// be posted to a shared space on its own. Phase 2 adds edges and checks.

// An equation number as printed: "(12)", "(3.4)", "(2a)", "(A.1)".
const LABEL = /\((?:[A-Z]\.)?\d{1,3}(?:\.\d{1,3})?[a-z]?\)/g;

// The paper's number for an equation, from text-layer text on its line. The
// number sits at the right margin, so the last one on the line wins.
export function equationLabel(text) {
  const all = String(text || '').replace(/\s+/g, '').match(LABEL);
  return all ? all[all.length - 1] : '';
}

// The band to search for a region's label: the region's own lines, out to the
// right edge of the page, where numbers are printed.
export function labelBand([x, y, w, h]) {
  return [x, y, Math.max(w, 1 - x), h];
}

// Short name for an equation in lists and chips: its label, else "p. 3 eq".
export function eqName(eq, page) {
  if (eq && eq.label) return 'Eq. ' + eq.label;
  return page ? `Equation on p. ${page}` : 'Equation';
}

// Snapshot of a tag for a derivation.
export function eqRef(anno) {
  const out = { annoId: anno.id };
  if (anno.data.label) out.label = anno.data.label;
  if (anno.data.latex) out.latex = anno.data.latex;
  return out;
}

// A copied equation catches up with its tag (LaTeX read later, label edited).
// Returns the new Eq, or null when nothing changed.
export function refreshEq(eq, anno) {
  if (!eq || !anno || anno.deleted || anno.id !== eq.annoId) return null;
  const next = { ...eq, ...eqRef(anno) };
  return next.label !== eq.label || next.latex !== eq.latex ? next : null;
}

export function newDerivation(docId, targetAnno) {
  const target = eqRef(targetAnno);
  return {
    docId,
    title: 'Derive ' + (target.label ? 'Eq. ' + target.label : `the equation on p. ${targetAnno.data.page}`),
    target,
    from: [],
    steps: [],
    status: 'open',
  };
}

// Cleans what someone typed as a step: no $ delimiters or equation envs.
export function cleanStepLatex(s) {
  return String(s || '')
    .trim()
    .replace(/^\$\$?|\$\$?$/g, '')
    .replace(/^\\\[|\\\]$/g, '')
    .replace(/^\\begin\{(equation|align)\*?\}|\\end\{(equation|align)\*?\}$/g, '')
    .trim();
}

// Moves steps[i] by delta (-1 up, +1 down); out of range leaves it.
export function moveStep(steps, i, delta) {
  const j = i + delta;
  if (i < 0 || i >= steps.length || j < 0 || j >= steps.length) return steps;
  const out = steps.slice();
  [out[i], out[j]] = [out[j], out[i]];
  return out;
}
