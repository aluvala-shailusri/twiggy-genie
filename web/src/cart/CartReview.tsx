import type { Cart } from "../api/cart";

/** What a cart holds, as the server reports it: the items, the total, and any limits that clearing would end. */
export function CartReview({ cart, showLimits }: { cart: Cart; showLimits?: boolean }) {
  const t = cart.temporary;
  const limits = [
    ...t.diets.map((d) => `diet: ${d}`),
    ...t.allergens.map((a) => `avoid ${a.replaceAll("_", " ")}`),
    ...(t.maxTotal !== null ? [`budget ₹${t.maxTotal}`] : []),
  ];
  return (
    <div className="review">
      {cart.restaurant && <p className="kicker">{cart.restaurant.name}</p>}
      <ul className="review-lines">
        {cart.items.map((item) => (
          <li key={item.dishId}>
            <span>
              {item.quantity} × {item.name}
            </span>
            <span>₹{item.lineTotal}</span>
          </li>
        ))}
      </ul>
      <p className="review-total">
        <span>Total</span>
        <span>₹{cart.total}</span>
      </p>
      {showLimits && limits.length > 0 && (
        <p className="field-hint">
          This cart also holds limits that apply only to it ({limits.join(", ")}). Clearing the cart ends them. Your profile and safety settings stay as they are.
        </p>
      )}
    </div>
  );
}
