// Shared by the accessories' control surfaces for a desktop app (src/easyBridge.js).

/** An error a desktop app can show: what the HomeKit status code meant, in words. */
export function controlError(err, name, label) {
  const status = err?.hapStatus ?? err?.status;
  if (status === -70402) {
    return new Error(`${name} did not answer. ${label} was not changed.`);
  }
  if (status === -70410) {
    return new Error(`${name} does not accept this ${label} value.`);
  }
  return err instanceof Error ? err : new Error(String(err));
}
