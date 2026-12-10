// A localStorage stand-in for tests that can be told to fail.
export function fakeStorage(init = {}) {
  const data = new Map(Object.entries(init));
  const s = {
    failGet: false, failSet: false, data,
    getItem(k) { if (s.failGet) throw new Error('SecurityError'); return data.has(k) ? data.get(k) : null; },
    setItem(k, v) { if (s.failSet) throw new Error('QuotaExceededError'); data.set(k, String(v)); },
    removeItem(k) { if (s.failSet) throw new Error('SecurityError'); data.delete(k); },
  };
  return s;
}
