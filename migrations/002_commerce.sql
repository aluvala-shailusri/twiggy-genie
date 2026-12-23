-- Catalog (official dataset IDs are the primary keys), carts, confirmations and orders.

CREATE TABLE restaurants (
  id          text PRIMARY KEY,
  name        text NOT NULL,
  city        text NOT NULL,
  cuisine     text NOT NULL,
  description text NOT NULL, -- untrusted text: displayed, never interpreted
  lat         double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng         double precision NOT NULL CHECK (lng BETWEEN -180 AND 180),
  rating      double precision NOT NULL CHECK (rating BETWEEN 0 AND 5),
  open_hours  text NOT NULL, -- informational; only is_open is enforced
  is_open     boolean NOT NULL,
  price_band  smallint NOT NULL CHECK (price_band BETWEEN 1 AND 4)
);
CREATE INDEX restaurants_city_cuisine_idx ON restaurants (city, cuisine);

CREATE TABLE dishes (
  id            text PRIMARY KEY,
  restaurant_id text NOT NULL REFERENCES restaurants (id),
  name          text NOT NULL,
  veg_type      text NOT NULL CHECK (veg_type IN ('veg', 'egg', 'nonveg')),
  jain_friendly boolean NOT NULL,
  spice_level   smallint NOT NULL CHECK (spice_level BETWEEN 0 AND 5),
  allergens     text[], -- NULL means unknown, which is not the same as none
  price_paise   integer NOT NULL CHECK (price_paise > 0),
  prep_minutes  integer NOT NULL CHECK (prep_minutes > 0),
  rating        double precision NOT NULL CHECK (rating BETWEEN 0 AND 5)
);
CREATE INDEX dishes_restaurant_id_idx ON dishes (restaurant_id);

ALTER TABLE profiles
  ADD COLUMN lat     double precision CHECK (lat BETWEEN -90 AND 90),
  ADD COLUMN lng     double precision CHECK (lng BETWEEN -180 AND 180),
  ADD COLUMN version integer NOT NULL DEFAULT 0,
  ADD CONSTRAINT profiles_location_check CHECK ((lat IS NULL) = (lng IS NULL));

-- One active cart per user. The row is never deleted, so its version only grows.
CREATE TABLE carts (
  user_id              uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  restaurant_id        text REFERENCES restaurants (id),
  version              integer NOT NULL DEFAULT 0,
  temp_diets           text[] NOT NULL DEFAULT '{}',
  temp_allergens       text[] NOT NULL DEFAULT '{}',
  temp_max_total_paise integer CHECK (temp_max_total_paise > 0),
  updated_at           timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE cart_items (
  user_id  uuid NOT NULL REFERENCES carts (user_id) ON DELETE CASCADE,
  dish_id  text NOT NULL REFERENCES dishes (id),
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 50),
  PRIMARY KEY (user_id, dish_id)
);

CREATE TABLE order_confirmations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  restaurant_id   text NOT NULL REFERENCES restaurants (id),
  cart_version    integer NOT NULL,
  profile_version integer NOT NULL,
  items           jsonb NOT NULL,
  total_paise     integer NOT NULL CHECK (total_paise > 0),
  eta_minutes     integer NOT NULL CHECK (eta_minutes > 0),
  expires_at      timestamptz NOT NULL,
  consumed_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, user_id)
);
CREATE INDEX order_confirmations_user_id_idx ON order_confirmations (user_id);

CREATE TABLE orders (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  confirmation_id uuid NOT NULL UNIQUE,
  restaurant_id   text NOT NULL REFERENCES restaurants (id),
  restaurant_name text NOT NULL,
  status          text NOT NULL CHECK (
    status IN ('PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED')
  ),
  total_paise     integer NOT NULL CHECK (total_paise > 0),
  eta_minutes     integer NOT NULL CHECK (eta_minutes > 0),
  address         text,
  city            text NOT NULL,
  lat             double precision NOT NULL,
  lng             double precision NOT NULL,
  placed_at       timestamptz NOT NULL,
  -- An order can only use a confirmation that belongs to the same user.
  FOREIGN KEY (confirmation_id, user_id) REFERENCES order_confirmations (id, user_id) ON DELETE CASCADE
);
CREATE INDEX orders_user_placed_idx ON orders (user_id, placed_at DESC);

CREATE TABLE order_items (
  order_id         uuid NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  dish_id          text NOT NULL REFERENCES dishes (id),
  name             text NOT NULL,
  veg_type         text NOT NULL,
  jain_friendly    boolean NOT NULL,
  allergens        text[],
  quantity         integer NOT NULL CHECK (quantity > 0),
  unit_price_paise integer NOT NULL CHECK (unit_price_paise > 0),
  PRIMARY KEY (order_id, dish_id)
);

CREATE FUNCTION refuse_order_item_update() RETURNS trigger
  LANGUAGE plpgsql SET search_path = ''
  AS $$ BEGIN RAISE EXCEPTION 'order items are immutable'; END $$;
CREATE TRIGGER order_items_immutable BEFORE UPDATE ON order_items
  FOR EACH ROW EXECUTE FUNCTION refuse_order_item_update();

CREATE TABLE order_status_events (
  order_id    uuid NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  status      text NOT NULL,
  occurred_at timestamptz NOT NULL,
  PRIMARY KEY (order_id, status)
);

ALTER TABLE restaurants ENABLE ROW LEVEL SECURITY;
ALTER TABLE dishes ENABLE ROW LEVEL SECURITY;
ALTER TABLE carts ENABLE ROW LEVEL SECURITY;
ALTER TABLE cart_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_confirmations ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_status_events ENABLE ROW LEVEL SECURITY;
