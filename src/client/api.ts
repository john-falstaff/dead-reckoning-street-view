export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** Server clock minus ours, so every device counts down to the same moment. */
let clockOffset = 0;
export const serverNow = (): number => Date.now() + clockOffset;
export function syncClock(serverTime: number | undefined): void {
  if (typeof serverTime === 'number') clockOffset = serverTime - Date.now();
}

export async function api<T>(path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin',
    });
  } catch {
    throw new ApiError(0, 'No connection. Check your signal and try again.');
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    // not JSON
  }
  if (!res.ok) throw new ApiError(res.status, (data as { error?: string } | null)?.error || `The server said ${res.status}.`);
  syncClock((data as { serverNow?: number } | null)?.serverNow);
  return data as T;
}
