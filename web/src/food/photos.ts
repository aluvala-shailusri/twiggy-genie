/**
 * The local photo set. Each entry says what the picture shows, as checked by looking at it.
 * It is not a mapping to catalog dishes: nothing here is matched to a dish by name.
 * Sources and licences are in `../assets/photos/sources.json`.
 */
import biryaniEgg500 from "../assets/photos/biryani-egg-500.jpg";
import biryaniEgg1280 from "../assets/photos/biryani-egg-1280.jpg";
import biryaniPlatter500 from "../assets/photos/biryani-platter-500.jpg";
import biryaniPlatter1280 from "../assets/photos/biryani-platter-1280.jpg";
import curryNaan500 from "../assets/photos/curry-naan-500.jpg";
import curryNaan1280 from "../assets/photos/curry-naan-1280.jpg";
import dosa500 from "../assets/photos/dosa-500.jpg";
import dosa1280 from "../assets/photos/dosa-1280.jpg";
import gulabJamun500 from "../assets/photos/gulab-jamun-500.jpg";
import gulabJamun1280 from "../assets/photos/gulab-jamun-1280.jpg";
import idliSambar500 from "../assets/photos/idli-sambar-500.jpg";
import idliSambar1280 from "../assets/photos/idli-sambar-1280.jpg";
import noodles500 from "../assets/photos/noodles-500.jpg";
import noodles1280 from "../assets/photos/noodles-1280.jpg";
import paneerTikka500 from "../assets/photos/paneer-tikka-500.jpg";
import paneerTikka1280 from "../assets/photos/paneer-tikka-1280.jpg";
import pavBhaji500 from "../assets/photos/pav-bhaji-500.jpg";
import pavBhaji1280 from "../assets/photos/pav-bhaji-1280.jpg";

/** `position` keeps the food in frame when a card crops the picture. */
const photo = (small: string, large: string, alt: string, position = "50% 50%") => ({ small, large, alt, position });

export const PHOTOS = {
  "biryani-egg": photo(biryaniEgg500, biryaniEgg1280, "Biryani topped with boiled egg and fried onions"),
  "biryani-platter": photo(biryaniPlatter500, biryaniPlatter1280, "Round steel platter of biryani with lemon slices"),
  "curry-naan": photo(curryNaan500, curryNaan1280, "Orange curry and naan on a steel tray"),
  dosa: photo(dosa500, dosa1280, "Folded dosa on a banana leaf"),
  "gulab-jamun": photo(gulabJamun500, gulabJamun1280, "Gulab jamun piled in a glass bowl"),
  "idli-sambar": photo(idliSambar500, idliSambar1280, "Two idlis with sambar and chutney", "50% 100%"),
  noodles: photo(noodles500, noodles1280, "Plate of stir-fried noodles with spring onion"),
  "paneer-tikka": photo(paneerTikka500, paneerTikka1280, "Paneer tikka with peppers on a sizzler plate"),
  "pav-bhaji": photo(pavBhaji500, pavBhaji1280, "Bowl of bhaji with a bread roll"),
};

export type PhotoId = keyof typeof PHOTOS;
