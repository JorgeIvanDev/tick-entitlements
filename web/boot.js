// Runs first and needs nothing else. If a page cannot start, it says so instead of waiting for ever.
(() => {
  const tell = () => {
    const root = document.documentElement, main = document.querySelector('main');
    if (root.dataset.started || !main || document.getElementById('not-started')) return;
    const card = document.createElement('section'), title = document.createElement('h2'), text = document.createElement('p'), again = document.createElement('button');
    card.id = 'not-started'; card.className = 'card center';
    title.textContent = 'This page could not start';
    text.textContent = 'The connection may be slow or interrupted. Nothing was sent, and nothing you had is lost.';
    again.type = 'button'; again.className = 'primary'; again.textContent = 'Try again';
    again.addEventListener('click', () => location.reload());
    card.append(title, text, again);
    if (/^\s*Opening/.test(main.textContent)) main.replaceChildren(card); else main.prepend(card);
  };
  addEventListener('error', (e) => { if (e.target instanceof HTMLScriptElement) { if (document.readyState === 'loading') addEventListener('DOMContentLoaded', tell); else tell(); } }, true);
  setTimeout(tell, 12_000);
})();
