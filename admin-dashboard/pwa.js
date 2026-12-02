(() => {
  const installButton = document.getElementById('install-app-button');
  if (!installButton) return;

  let installPrompt = null;
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches
    || window.navigator.standalone === true;
  const isIos = /iphone|ipad|ipod/i.test(window.navigator.userAgent);

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/admin-portal/service-worker.js', { scope: '/admin-portal/' })
      .catch((error) => console.error('Échec de l’enregistrement du service worker Acemia Admin :', error));
  }

  if (isIos && !isStandalone) installButton.classList.remove('hidden');

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    installPrompt = event;
    installButton.classList.remove('hidden');
  });

  window.addEventListener('appinstalled', () => {
    installPrompt = null;
    installButton.classList.add('hidden');
  });

  installButton.addEventListener('click', async () => {
    if (!installPrompt) {
      window.alert('Pour installer Acemia Admin sur iPhone ou iPad : ouvrez le menu de partage de Safari, puis choisissez « Sur l’écran d’accueil ».');
      return;
    }

    const prompt = installPrompt;
    installPrompt = null;
    await prompt.prompt();
    await prompt.userChoice;
    installButton.classList.add('hidden');
  });
})();
