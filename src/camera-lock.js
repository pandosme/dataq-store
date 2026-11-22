const pending = new Map();

export async function withCameraLock(serial, action) {
  const previous = pending.get(serial) || Promise.resolve();
  const result = previous.then(action);
  const settled = result.then(() => {}, () => {});
  pending.set(serial, settled);
  try {
    return await result;
  } finally {
    if (pending.get(serial) === settled) pending.delete(serial);
  }
}
