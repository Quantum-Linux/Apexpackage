/**
 * accounts/index.js — public surface of the APEX Accounts integration.
 */
export {
  ApexAccounts,
  AccountsError,
  createApexAccounts,
  decodeJwt,
  base64urlDecode,
  normalizeSession,
  normalizeProfile,
  ACCOUNTS_API_PREFIX,
} from './APEX-ACCOUNTS.js';
