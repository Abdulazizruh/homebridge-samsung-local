/**
 * Marks one tile of an accessory as its face. The Home app shows the tiles of one accessory as a
 * group and puts the primary one in front; without one it picks by itself, sometimes a sensor.
 * Only one tile is primary: a tile that was before and is no longer chosen is unmarked.
 */
export function markPrimary(accessory, primary) {
  for (const service of accessory.services) {
    const want = service === primary;
    if (Boolean(service.isPrimaryService) !== want) {
      service.setPrimaryService(want);
    }
  }
}

/**
 * Puts an accessory's main part first among its parts, right after its information. The Home app
 * was seen to draw the accessory by its first part whatever is marked primary: an air conditioner
 * whose climate part was added after its fan (kept from before the air-conditioner style) showed as
 * a fan, on its tile and when the bridge is added. Only the order changes: every part keeps its
 * identity, its name and its values. Returns whether anything moved.
 */
export function mainFirst(accessory, main) {
  const list = accessory?.services;
  const at = list?.indexOf(main) ?? -1;
  if (at <= 1) {
    return false; // not there, or already first after the information
  }
  list.splice(at, 1);
  list.splice(Math.min(1, list.length), 0, main);
  return true;
}
