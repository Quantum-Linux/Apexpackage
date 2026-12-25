/*
 * bridge.js — injected into the APEX PACKAGE dashboard inside the Android shell.
 *
 * The dashboard downloads files by fetching a Blob and clicking a detached
 * <a download href="blob:...">. Android WebView has no Blob download support,
 * so this script intercepts those clicks and hands the bytes to the native
 * ApexAndroid.saveFile(name, base64) bridge, which writes the file to the
 * public Downloads folder.
 */
(function () {
  'use strict';
  if (window.__apexBridgeInstalled) return;
  window.__apexBridgeInstalled = true;
  var bridge = window.ApexAndroid;
  if (!bridge) return;

  var blobUrls = new Map();
  var origCreate = URL.createObjectURL.bind(URL);
  var origRevoke = URL.revokeObjectURL.bind(URL);

  URL.createObjectURL = function (obj) {
    var url = origCreate(obj);
    try { blobUrls.set(url, obj); } catch (e) { /* ignore */ }
    return url;
  };

  // The dashboard revokes the Blob URL right after click(); keep it alive
  // long enough for the bridge to read the bytes.
  URL.revokeObjectURL = function (url) {
    setTimeout(function () {
      try { blobUrls.delete(url); } catch (e) { /* ignore */ }
      try { origRevoke(url); } catch (e) { /* ignore */ }
    }, 60000);
  };

  function send(name, blob) {
    var reader = new FileReader();
    reader.onload = function () {
      var text = String(reader.result || '');
      var comma = text.indexOf(',');
      if (comma < 0) return;
      try {
        bridge.saveFile(name || 'download.bin', text.slice(comma + 1));
      } catch (e) { /* ignore */ }
    };
    reader.onerror = function () {
      try { bridge.toast('Could not read the download'); } catch (e) { /* ignore */ }
    };
    reader.readAsDataURL(blob);
  }

  var origClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    try {
      var href = this.href || '';
      if (this.hasAttribute('download') && href.indexOf('blob:') === 0) {
        var blob = blobUrls.get(href);
        if (blob) {
          send(this.getAttribute('download') || 'download.bin', blob);
          return;
        }
      }
    } catch (e) { /* fall through */ }
    return origClick.apply(this, arguments);
  };
})();
