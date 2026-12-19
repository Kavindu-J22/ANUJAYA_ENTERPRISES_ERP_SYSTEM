export function createSnapshotRefresh() {
  let active;
  let pending;
  let flight;
  return (run, version, force = false) => {
    if (flight) {
      if (force || run !== active.run || version !== active.version) pending = { run, version };
      return flight;
    }
    active = { run, version };
    flight = Promise.resolve().then(async () => {
      try {
        while (active) {
          await active.run();
          active = pending;
          pending = undefined;
        }
      } finally {
        active = pending = flight = undefined;
      }
    });
    return flight;
  };
}

export function snapshotFailure(response, endpoint) {
  const status = response?.status;
  const kind = response?.kind;
  const path = response?.endpoint || endpoint;
  const detail = status && status >= 400 ? `HTTP ${status}`
    : kind === 'timeout' ? (response.phase === 'download' ? 'timed out downloading the response' : 'timed out waiting for response headers')
      : kind === 'network' ? 'network error' : response?.phase === 'parse' ? 'invalid JSON response' : 'verification failed';
  const reference = response?.requestId ? ` (request ${response.requestId})` : '';
  return Object.assign(new Error(`${path}: ${detail}${reference}`), {
    retryable: [408, 429, 502, 503, 504].includes(status) || kind === 'network'
  });
}

export async function readSnapshot(requests, onFailure) {
  const failures = [];
  const results = await Promise.all(requests.map(async ([endpoint, load]) => {
    let result;
    try {
      result = await load();
      if (result?.success) return result;
    } catch {
      // Keep waiting for siblings even when an API method rejects.
    }
    const failure = snapshotFailure(result, endpoint);
    failures.push(failure);
    onFailure(failure);
    return result;
  }));
  if (failures.length) throw failures.find(error => !error.retryable) || failures[0];
  return results;
}

export async function withSnapshotRetry(work, isCurrent, onFailure, backoff = 1000) {
  for (let attempt = 0; attempt < 2 && isCurrent(); attempt++) {
    try {
      return await work();
    } catch (error) {
      onFailure(error);
      if (!error.retryable || attempt === 1) return;
      await new Promise(resolve => setTimeout(resolve, backoff));
    }
  }
}
