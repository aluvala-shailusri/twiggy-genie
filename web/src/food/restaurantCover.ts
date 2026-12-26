import { IMAGE_KEYS, RESTAURANT_COVER } from "./imageMap.generated";
import { photoForDish } from "./dishPhoto";
import { PHOTOS, type PhotoId } from "./photos";

export interface Cover {
  photo: PhotoId;
  /** A dish on this restaurant's own menu that the picture shows. */
  dish: string;
}

/**
 * The picture for a restaurant card, by official restaurant ID. The catalog has no photographs of restaurants, so
 * this is always a picture of a dish that is on that restaurant's menu, never of the restaurant, and the card says so.
 * An ID this app has no mapping for gets the neutral placeholder.
 */
export function restaurantCover(id: string): Cover | undefined {
  const number = /^R\d{3}$/.test(id) ? Number(id.slice(1)) : 0;
  const entry = RESTAURANT_COVER[number - 1];
  const key = entry && IMAGE_KEYS[entry[0]];
  // A family picture that is not in this build gives way to a picture of the dish it stands for, which is on the menu.
  const photo = key && PHOTOS[key] ? key : entry && photoForDish(entry[1]);
  return entry && photo ? { photo, dish: entry[1] } : undefined;
}
