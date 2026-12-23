/*
 * Musiqora crash reporter.
 *
 * Sends uncaught errors and unhandled promise rejections to the server
 * (POST /api/client-errors), where they appear in the server log and in Sentry
 * when SENTRY_DSN is set. Loaded before the other scripts so it also catches
 * errors while they start up.
 *
 * Limits, so a broken loop can't flood the server or use the user's data:
 * at most 10 reports per page load, and each distinct message only once.
 */
(function (window) {
  'use strict';

  const MAX_REPORTS = 10;
  const APP_VERSION = '3.3.0';
  const CLOUD_SERVER = 'https://musiqora-backend.onrender.com';
  const sent = new Set();
  let count = 0;

  function serverBase() {
    try {
      if (window.app && typeof window.app.getServerBaseUrl === 'function') {
        const base = window.app.getServerBaseUrl();
        if (base) return base.replace(/\/+$/, '');
      }
      if (window.AndroidBridge && typeof window.AndroidBridge.getServerUrl === 'function') {
        const base = window.AndroidBridge.getServerUrl();
        if (base) return base.replace(/\/+$/, '');
      }
      const saved = localStorage.getItem('musiqora_server_url');
      if (saved) return saved.replace(/\/+$/, '');
    } catch (_) { }
    // A page served by the server itself can use relative URLs.
    if (location.hostname && location.hostname !== 'appassets.androidplatform.net') return '';
    return CLOUD_SERVER;
  }

  function report(kind, message, source, line, stack) {
    try {
      message = String(message || 'Unknown error');
      // Browser noise that says nothing about our code.
      if (/^Script error\.?$/i.test(message) || /ResizeObserver loop/i.test(message)) return;
      // Expected while offline; the app already handles it.
      if (!navigator.onLine) return;
      const key = kind + '|' + message + '|' + (source || '') + '|' + (line || '');
      if (sent.has(key) || count >= MAX_REPORTS) return;
      sent.add(key);
      count += 1;

      const payload = JSON.stringify({
        platform: window.AndroidBridge ? 'android-webview' : 'web',
        kind,
        message: message.slice(0, 500),
        source: String(source || '').slice(0, 300),
        line: line || null,
        stack: String(stack || '').slice(0, 4000),
        app_version: APP_VERSION,
        page: location.pathname
      });
      fetch(serverBase() + '/api/client-errors', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        keepalive: true
      }).catch(() => { });
    } catch (_) {
      // Never let error reporting cause an error.
    }
  }

  window.addEventListener('error', (event) => {
    // Failed <img>/<audio> loads also fire 'error' but carry no message; skip them.
    if (!event || !event.message) return;
    report('error', event.message, event.filename, event.lineno, event.error && event.error.stack);
  });

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event && event.reason;
    // Cancelled fetches (AbortController) are normal: search cancels the previous request.
    if (reason && (reason.name === 'AbortError' || /abort/i.test(String(reason.message || '')))) return;
    const message = reason && reason.message ? reason.message : String(reason);
    report('unhandledrejection', message, '', null, reason && reason.stack);
  });

  // Lets other code report a caught error worth knowing about.
  window.musiqoraReportError = (message, detail) => report('manual', message, '', null, detail || '');
})(window);
