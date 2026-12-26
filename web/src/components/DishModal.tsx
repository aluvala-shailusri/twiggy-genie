import type { ReactNode } from "react";
import type { PhotoId } from "../food/photos";
import type { Dish } from "../food/types";
import { FoodImage } from "./FoodImage";
import { allergenText, Rating, VEG_LABEL, VegMark } from "./Badges";
import { Dialog } from "./Dialog";
import { CloseIcon, PlateIcon } from "./Icons";

const SPICE = ["Not spicy", "Mild", "Medium", "Hot", "Very hot", "Extra hot"];

/** A detail panel. `children` is whatever the screen offers to do with the dish, such as adding it. */
export function DishModal({ dish, restaurantName, photo, onClose, returnFocus, children }: { dish: Dish; restaurantName: string; photo?: PhotoId; onClose: () => void; returnFocus: HTMLElement | null; children?: ReactNode }) {
  return (
    <Dialog labelledBy="dish-title" onClose={onClose} returnFocus={returnFocus}>
      <button type="button" className="icon-button modal-close" aria-label="Close dish details" onClick={onClose}>
        <CloseIcon />
      </button>
      <div className="modal-media">
        {photo ? (
          // The same picture the card showed, never a different one.
          <FoodImage photo={photo} label={dish.name} sizes="(min-width: 640px) 520px, 92vw" eager />
        ) : (
          <>
            <PlateIcon />
            <span>No dish photo</span>
          </>
        )}
      </div>
      <div className="modal-body">
        <p className="kicker">{restaurantName}</p>
        <div className="card-title">
          <VegMark type={dish.vegType} />
          <h2 id="dish-title">{dish.name}</h2>
        </div>
        <p className="price">₹{dish.price}</p>
        <dl className="facts">
          <div>
            <dt>Type</dt>
            <dd>{VEG_LABEL[dish.vegType]}</dd>
          </div>
          <div>
            <dt>Jain</dt>
            <dd>{dish.jainFriendly ? "Jain friendly" : "Not marked Jain friendly"}</dd>
          </div>
          <div>
            <dt>Spice</dt>
            <dd>
              {SPICE[dish.spiceLevel] ?? "Unknown"} ({dish.spiceLevel}/5)
            </dd>
          </div>
          <div>
            <dt>Preparation</dt>
            <dd>{dish.prepMinutes} min</dd>
          </div>
          <div>
            <dt>Rating</dt>
            <dd>
              <Rating value={dish.rating} />
            </dd>
          </div>
          <div>
            <dt>Allergens</dt>
            <dd>{allergenText(dish.allergens)}</dd>
          </div>
        </dl>
        {children}
      </div>
    </Dialog>
  );
}
