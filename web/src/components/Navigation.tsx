import { CartIcon, CompassIcon, ProfileIcon, ReceiptIcon, SparkIcon } from "./Icons";

type Props = { current: string; cartCount: number | null };

const is = (current: string, ...names: string[]) => (names.includes(current) ? "page" : undefined);

/** The one navigation bar: the brand, three destinations, the cart and the account. */
export function AppHeader({ current, cartCount, signedIn }: Props & { signedIn: boolean }) {
  return (
    <header className="topbar">
      <div className="topbar-inner">
        <a className="brand" href="#/">
          <span className="brand-mark" aria-hidden="true">
            <SparkIcon />
          </span>
          Twiggy <em>Genie</em>
        </a>
        <nav className="topnav" aria-label="Main">
          <a href="#/" aria-current={is(current, "home", "menu")}>
            Discover
          </a>
          <a href="#/orders" aria-current={is(current, "orders", "order")}>
            Orders
          </a>
          <a href="#/genie" aria-current={is(current, "genie")}>
            Ask Genie
          </a>
        </nav>
        <div className="topbar-actions">
          <a
            href="#/cart"
            className="icon-button cart-link"
            aria-label={cartCount ? `Cart, ${cartCount} ${cartCount === 1 ? "item" : "items"}` : "Cart"}
            aria-current={is(current, "cart")}
          >
            <CartIcon />
            {cartCount ? <span className="cart-badge" aria-hidden="true">{cartCount > 99 ? "99+" : cartCount}</span> : null}
          </a>
          <a
            href={signedIn ? "#/profile" : "#/signin"}
            className="icon-button"
            aria-label={signedIn ? "Profile" : "Sign in"}
            aria-current={is(current, "profile", "safety", "signin", "signup")}
          >
            <ProfileIcon />
          </a>
        </div>
      </div>
    </header>
  );
}

/** Phone navigation. CSS shows this instead of the header's links. */
export function TabBar(props: Props) {
  return (
    <nav className="tabbar" aria-label="Sections">
      <a href="#/" aria-current={is(props.current, "home", "menu")}>
        <CompassIcon />
        Discover
      </a>
      <a href="#/orders" aria-current={is(props.current, "orders", "order")}>
        <ReceiptIcon />
        Orders
      </a>
      <a href="#/genie" aria-current={is(props.current, "genie")}>
        <SparkIcon />
        Genie
      </a>
      <a href="#/cart" aria-current={is(props.current, "cart")}>
        <CartIcon />
        Cart{props.cartCount ? <span className="visually-hidden">, {props.cartCount} items</span> : null}
        {props.cartCount ? <span className="cart-badge" aria-hidden="true">{props.cartCount > 99 ? "99+" : props.cartCount}</span> : null}
      </a>
    </nav>
  );
}
