import { CartIcon, CompassIcon, ProfileIcon, ReceiptIcon, SparkIcon } from "./Icons";

type Props = { onUnavailable: (what: string) => void };
type HeaderProps = Props & { signedIn: boolean; current: string; cartCount: number | null };

export function AppHeader(props: HeaderProps) {
  const { signedIn, current } = props;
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
          <a href="#/" aria-current={current === "home" || current === "menu" ? "page" : undefined}>
            Discover
          </a>
          <a href="#/orders" aria-current={current === "orders" || current === "order" ? "page" : undefined}>
            Orders
          </a>
          <a href="#/genie" aria-current={current === "genie" ? "page" : undefined}>
            Ask Genie
          </a>
        </nav>
        <div className="topbar-actions">
          <a
            href="#/cart"
            className="icon-button cart-link"
            aria-label={props.cartCount ? `Cart, ${props.cartCount} ${props.cartCount === 1 ? "item" : "items"}` : "Cart"}
            aria-current={current === "cart" ? "page" : undefined}
          >
            <CartIcon />
            {props.cartCount ? <span className="cart-badge" aria-hidden="true">{props.cartCount > 99 ? "99+" : props.cartCount}</span> : null}
          </a>
          <a
            href={signedIn ? "#/profile" : "#/signin"}
            className="icon-button"
            aria-label={signedIn ? "Profile" : "Sign in"}
            aria-current={current === "profile" || current === "signin" || current === "signup" ? "page" : undefined}
          >
            <ProfileIcon />
          </a>
        </div>
      </div>
    </header>
  );
}

/** Phone navigation. CSS shows either this or the header's, never both. */
export function TabBar(props: Props & { current: string; cartCount: number | null }) {
  return (
    <nav className="tabbar" aria-label="Sections">
      <a href="#/" aria-current={props.current === "home" || props.current === "menu" ? "page" : undefined}>
        <CompassIcon />
        Discover
      </a>
      <a href="#/orders" aria-current={props.current === "orders" || props.current === "order" ? "page" : undefined}>
        <ReceiptIcon />
        Orders
      </a>
      <a href="#/genie" aria-current={props.current === "genie" ? "page" : undefined}>
        <SparkIcon />
        Genie
      </a>
      <a href="#/cart" aria-current={props.current === "cart" ? "page" : undefined}>
        <CartIcon />
        Cart{props.cartCount ? <span className="visually-hidden">, {props.cartCount} items</span> : null}
        {props.cartCount ? <span className="cart-badge" aria-hidden="true">{props.cartCount > 99 ? "99+" : props.cartCount}</span> : null}
      </a>
    </nav>
  );
}
