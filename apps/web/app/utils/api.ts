export class UnauthorizedError extends Error {
  constructor(message = 'Sign in required.') {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

export function redirectToLogin() {
  if (typeof window === 'undefined') return;
  const callbackUrl = encodeURIComponent(`${window.location.pathname}${window.location.search}`);
  // A 401 can originate in a stream or background poll, outside a React render.
  // Replace the expired page so Back does not immediately redirect again.
  const login = new URL('/login', window.location.origin);
  window.location.replace(`${login.href}?callbackUrl=${callbackUrl}`);
}

export function apiHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    ...extra,
  };
}

export async function apiFetch(input: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(input, init);
  if (response.status === 401) {
    redirectToLogin();
    throw new UnauthorizedError('Sign in required.');
  }
  return response;
}

export async function parseJsonSafe<T = Record<string, unknown>>(response: Response): Promise<T | null> {
  if (response.status === 204) return null;
  const text = await response.text();
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}
