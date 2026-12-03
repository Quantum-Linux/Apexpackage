/**
 * build-engine/limits.js — hard build limits and their reporting.
 */
import { MB } from '../formats/binary.js';

/** @typedef {{ maxUploadBytes: number, maxExtractedBytes: number, maxFileCount: number, maxBuildMs: number, maxBuildMemoryMb: number, allowDependencyInstall: boolean, network: 'deny'|'allow' }} BuildLimits */

/**
 * @param {Partial<BuildLimits>} [input]
 * @returns {BuildLimits}
 */
export function resolveLimits(input = {}) {
  return {
    maxUploadBytes: input.maxUploadBytes ?? 50 * MB,
    maxExtractedBytes: input.maxExtractedBytes ?? 200 * MB,
    maxFileCount: input.maxFileCount ?? 20000,
    maxBuildMs: input.maxBuildMs ?? 5 * 60 * 1000,
    maxBuildMemoryMb: input.maxBuildMemoryMb ?? 512,
    allowDependencyInstall: input.allowDependencyInstall ?? false,
    network: input.network ?? 'deny',
  };
}

/** @param {BuildLimits} limits */
export function describeLimits(limits) {
  return {
    upload: `${Math.round(limits.maxUploadBytes / MB)} MiB`,
    extracted: `${Math.round(limits.maxExtractedBytes / MB)} MiB`,
    files: limits.maxFileCount,
    duration: `${Math.round(limits.maxBuildMs / 1000)}s`,
    memory: `${limits.maxBuildMemoryMb} MiB`,
    dependencyInstall: limits.allowDependencyInstall ? 'allowed' : 'disabled',
    network: limits.network,
  };
}
