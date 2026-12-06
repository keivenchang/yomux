const setupStatus = document.getElementById('setupStatus');
const setupSecurity = document.getElementById('setupSecurity');
const setupCheckMs = 1500;

// Localized strings injected server-side by setup_auth_html() (window.__setupStrings). If that inline
// bootstrap is absent, keep the already-localized server-rendered status instead of introducing a
// parallel English fallback table. Strings render verbatim; a casing transform would mangle scripts.
const setupInitialStatus = String(setupStatus?.textContent || '').replace(/[.…]+$/, '');
const SETUP_STRINGS = Object.assign({
  waiting: setupInitialStatus,
  waitingServer: setupInitialStatus,
  authUpdated: setupInitialStatus,
}, window.__setupStrings || {});

if (setupSecurity && location.protocol === 'https:') {
  setupSecurity.hidden = true;
}

const setupAuthPath = document.getElementById('setupAuthPath');
const setupCopyPath = document.getElementById('setupCopyPath');
const setupCopyStatus = document.getElementById('setupCopyStatus');

if (setupAuthPath && setupCopyPath && setupCopyStatus) {
  setupCopyPath.hidden = false;
  setupCopyPath.addEventListener('click', async () => {
    setupCopyStatus.textContent = '';
    try {
      await navigator.clipboard.writeText(setupAuthPath.textContent);
      setupCopyStatus.textContent = SETUP_STRINGS.copiedPath;
    } catch {
      // Clipboard API can reject on a self-signed HTTPS page. Select only the path for copy.
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(setupAuthPath);
      selection.removeAllRanges();
      selection.addRange(range);
      let copied;
      try {
        copied = document.execCommand('copy');
      } catch {
        copied = false;
      }
      if (copied) selection.removeAllRanges();
      setupCopyStatus.textContent = copied ? SETUP_STRINGS.copiedPath : SETUP_STRINGS.clipboardUnavailable;
    }
  });
}

function setWaitingStatus(text) {
  if (!setupStatus) return;
  const label = String(text || SETUP_STRINGS.waiting).replace(/[.…]+$/, '');
  setupStatus.textContent = label;
  const dots = document.createElement('span');
  dots.className = 'setup-dots';
  dots.setAttribute('aria-hidden', 'true');
  dots.innerHTML = '<span>.</span><span>.</span><span>.</span>';
  setupStatus.append(dots);
}

// Submitting the first-admin form creates the account before its redirect (and login cookie) reach
// the browser. A poll that lands in between must not reload the page, which would cancel that redirect.
let setupSubmitting = false;
document.getElementById('setupForm')?.addEventListener('submit', () => { setupSubmitting = true; });

async function checkAuthSetup() {
  if (setupSubmitting) return;
  try {
    const response = await fetch('/api/auth-setup', {cache: 'no-store'});
    if (!response.ok) {
      setWaitingStatus();
      return;
    }
    const payload = await response.json();
    if (setupSubmitting) return;
    if (payload.setup_required === false) {
      if (setupStatus) setupStatus.textContent = SETUP_STRINGS.authUpdated;
      window.location.reload();
      return;
    }
    setWaitingStatus();
  } catch (_error) {
    setWaitingStatus(SETUP_STRINGS.waitingServer);
  }
}

setInterval(checkAuthSetup, setupCheckMs);
checkAuthSetup();
