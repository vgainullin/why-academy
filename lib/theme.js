// Light or dark theme: the saved choice, else the system setting. Loaded in
// <head> so a page never flashes the other theme. A button with id
// "theme-btn" switches it.
(function () {
  const system = matchMedia('(prefers-color-scheme: dark)');
  const dark = () => (localStorage.getItem('theme') || (system.matches ? 'dark' : 'light')) === 'dark';
  function apply() {
    document.documentElement.dataset.theme = dark() ? 'dark' : 'light';
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = dark() ? '#1e3a8a' : '#2563eb';
    const btn = document.getElementById('theme-btn');
    if (btn) btn.setAttribute('aria-pressed', String(dark()));
  }
  apply();
  system.addEventListener('change', apply);
  document.addEventListener('DOMContentLoaded', () => {
    apply();
    const btn = document.getElementById('theme-btn');
    if (btn) btn.addEventListener('click', () => {
      localStorage.setItem('theme', dark() ? 'light' : 'dark');
      apply();
    });
  });
})();
