// Keep the fallback independent of the app's module graph. Even a missing
// dependency of a dependency can prevent app.js from executing at all.
(() => {
  const startup = document.querySelector('[data-startup]');
  if (!startup) return;
  const reload = startup.querySelector('[data-startup-reload]');
  reload.hidden = true;
  reload.addEventListener('click', event => { event.preventDefault(); location.reload(); });
  function showProblem() {
    if (!startup.isConnected) return;
    startup.setAttribute('role','alert');
    startup.querySelector('strong').textContent = '工作台启动未完成';
    startup.querySelector('[data-startup-failure]').hidden = false;
    reload.hidden = false;
    const status = document.querySelector('[data-sync-message]');
    if (status) status.textContent = '暂时无法打开工作区';
    const connection = document.getElementById('connection-status');
    if (connection) connection.textContent = '启动未完成';
  }
  // DOMContentLoaded follows module evaluation even if a static import
  // failed. A stalled download needs an independent timeout as well.
  const timeout = setTimeout(showProblem, 15000);
  document.addEventListener('DOMContentLoaded', () => {
    clearTimeout(timeout);
    showProblem();
  }, { once:true });
})();
