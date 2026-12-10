export const subscriptionProviderId = 'openai';
export const subscriptionApi = 'openai-responses';
export const authorizationIssuer = 'https://auth.openai.com';
export const subscriptionResource = 'https://api.openai.com/v1';
export const callbackPath = '/auth/callback';

export function newCallbackAddress() {
  const port = 49152 + (crypto.getRandomValues(new Uint16Array(1))[0] & 16383);
  return `http://127.0.0.1:${port}${callbackPath}`;
}

export function isAuthorizationCallback(url: URL) {
  return url.protocol === 'http:' && url.hostname === '127.0.0.1' && Number(url.port) >= 49152 && url.pathname === callbackPath;
}
