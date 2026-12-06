'use strict';

function normalizeCredentialEndpoint(value) {
  try {
    const url = new URL(String(value || ''));
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      return null;
    }
    return url.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function customProviderCredentialId(baseUrl) {
  const source = normalizeCredentialEndpoint(baseUrl) || String(baseUrl || '').trim().toLowerCase();
  let hash = 2_166_136_261;
  for (let index = 0; index < source.length; index += 1) {
    hash ^= source.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return 'custom-' + (hash >>> 0).toString(16).padStart(8, '0');
}

module.exports = { customProviderCredentialId };
