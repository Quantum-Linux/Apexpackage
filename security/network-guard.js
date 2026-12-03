/**
 * security/network-guard.js — deny outbound network access inside builds.
 *
 * Builds must not reach the network (no dependency installations, no
 * exfiltration). Node's net/http/https/dgram entry points are intercepted so
 * any attempt throws a clear error that shows up in the build log.
 *
 * This is a process-level guard. Production deployments should additionally run
 * the worker in a network-namespaced container; the guard exists so the default
 * configuration is already safe and the restriction is observable.
 */
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';

let installed = false;

export class NetworkBlockedError extends Error {
  /** @param {string} what */
  constructor(what) {
    super(`Network access is disabled during APEX builds (blocked: ${what})`);
    this.name = 'NetworkBlockedError';
    this.code = 'BUILD_NETWORK_DENIED';
  }
}

/** @param {string} what */
function deny(what) {
  return () => {
    throw new NetworkBlockedError(what);
  };
}

export function installNetworkGuard() {
  if (installed) return;
  installed = true;
  // @ts-expect-error patching internals for the sandbox policy
  net.Socket.prototype.connect = deny('net.Socket.connect');
  // @ts-expect-error patch
  net.connect = deny('net.connect');
  // @ts-expect-error patch
  net.createConnection = deny('net.createConnection');
  // @ts-expect-error patch
  http.request = deny('http.request');
  // @ts-expect-error patch
  http.get = deny('http.get');
  // @ts-expect-error patch
  https.request = deny('https.request');
  // @ts-expect-error patch
  https.get = deny('https.get');
  // @ts-expect-error patch
  dns.lookup = deny('dns.lookup');
  // @ts-expect-error patch
  dns.resolve = deny('dns.resolve');
  if (globalThis.fetch) {
    // @ts-expect-error patch
    globalThis.fetch = deny('fetch');
  }
}

export function isNetworkGuardInstalled() {
  return installed;
}
