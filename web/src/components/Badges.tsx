import type { Dish } from "../food/types";
import { StarIcon } from "./Icons";

export const Rating = ({ value }: { value: number }) => (
  <span className="rating">
    <StarIcon />
    <span className="visually-hidden">Rated </span>
    {value.toFixed(1)}
  </span>
);

export const VEG_LABEL = { veg: "Vegetarian", egg: "Contains egg", nonveg: "Non-vegetarian" };

/** Shape and text carry the meaning, not colour alone. */
export const VegMark = ({ type }: { type: Dish["vegType"] }) => (
  <span className={`veg-mark is-${type}`} title={VEG_LABEL[type]}>
    <span className="visually-hidden">{VEG_LABEL[type]}</span>
  </span>
);

export function allergenText(allergens: string[] | null) {
  if (allergens === null) return "Allergens not known";
  if (allergens.length === 0) return "No allergens listed";
  return `Contains ${allergens.join(", ").replaceAll("_", " ")}`;
}
