"""
Builds the frontend's food-image assets and mapping from the supplied image pack.

    python web/scripts/build_food_images.py [PACK_DIR] [DATASET_DIR]

Reads (never writes) the pack's dish-images-v4.csv, restaurant-images-v4.csv, CREDITS.md and images/, plus the
official dataset JSON. Writes, under web/src:
  assets/food/<key>-400.jpg and <key>-800.jpg   resized copies of every image that is used
  assets/food/credits.json                      source and licence status of each used image
  food/imageMap.generated.ts                    dish ID -> image, restaurant ID -> cover (presentation only)

The dataset is only read, to pick covers: it is never changed and no business data is derived into it.
"""
import csv, json, os, re, sys, collections
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.dirname(HERE)
PACK = sys.argv[1] if len(sys.argv) > 1 else os.path.join(WEB, "..", "twiggy-professional-food-images", "twiggy-professional-food-images")
DATA = sys.argv[2] if len(sys.argv) > 2 else os.path.join(WEB, "..", "twiggy_genie_v1")
ASSETS = os.path.join(WEB, "src", "assets", "food")
os.makedirs(ASSETS, exist_ok=True)

dishes = json.load(open(os.path.join(DATA, "dishes.json"), encoding="utf8"))
restaurants = json.load(open(os.path.join(DATA, "restaurants.json"), encoding="utf8"))
dish_rows = {r["dish_id"]: r for r in csv.DictReader(open(os.path.join(PACK, "dish-images-v4.csv"), encoding="utf8"))}
rest_rows = {r["restaurant_id"]: r for r in csv.DictReader(open(os.path.join(PACK, "restaurant-images-v4.csv"), encoding="utf8"))}

variant = re.compile(r" \((Regular|Large|Special|Combo)\)$")
base = lambda name: variant.sub("", name)
file_key = lambda path: os.path.basename(path)[:-4]  # images/dishes/aloo-paratha-1.jpg -> aloo-paratha-1

# ---- dishes: exact dish ID, checked against the dataset's own name ----
errors = []
dish_key = {}
slug_of_base = {}
for d in dishes:
    row = dish_rows.get(d["id"])
    if not row or row["dish_name"] != d["name"]:
        errors.append(f"{d['id']}: csv name {row and row['dish_name']!r} is not {d['name']!r}")
        continue
    key = file_key(row["image_path"])
    slug = re.sub(r"-\d$", "", key)
    if slug_of_base.setdefault(base(d["name"]), slug) != slug:
        errors.append(f"{d['id']}: base dish {base(d['name'])!r} maps to two different dishes")
    if not os.path.exists(os.path.join(PACK, row["image_path"])):
        errors.append(f"{d['id']}: missing file {row['image_path']}")
    dish_key[d["id"]] = key
if errors:
    sys.exit("Mapping problems, nothing written:\n" + "\n".join(errors[:20]))

# ---- restaurants: a pictured dish must be on the restaurant's own menu ----
# What each family picture shows, by looking at it. A picture is used for a restaurant only when one of these
# dishes is on that restaurant's menu; otherwise it shows a dish that is. Pictures of food that is not in the
# dataset (jalebi, croissants, spices, kebab platters) are never used.
THALI, DOSA = {"Veg Thali (Coastal)"}, {"Masala Dosa", "Mysore Masala Dosa"}
SEAFOOD = {"Prawn Curry", "Fish Fry", "Crab Masala"}
CURRY = {"Butter Chicken", "Paneer Butter Masala"}
SALAD = {"Quinoa Salad", "Paneer Tikka Salad"}
NOODLES = {"Veg Hakka Noodles"}
SHOWS = {}
for i in range(1, 5):
    SHOWS[f"biryani-{i}"] = {"Hyderabadi Chicken Biryani"}
    SHOWS[f"desi-thali-{i}"] = THALI
    SHOWS[f"dosa-{i}"] = DOSA
    SHOWS[f"green-healthy-{i}"] = SALAD
    SHOWS[f"masala-curry-{i}"] = CURRY
    SHOWS[f"tiffin-south-indian-{i}"] = {"Idli Sambar"}
    SHOWS[f"coastal-seafood-{i}"] = SEAFOOD
for i in (1, 2, 4): SHOWS[f"chaat-{i}"] = {"Pani Puri"}
SHOWS["chaat-3"] = {"Bhel Puri"}
for i in (1, 2, 3): SHOWS[f"royal-indian-{i}"] = THALI
for i in (1, 2): SHOWS[f"tadka-north-indian-{i}"] = THALI
for i in (1, 3): SHOWS[f"dragon-chinese-{i}"] = NOODLES
for i in (2, 4): SHOWS[f"dragon-chinese-{i}"] = NOODLES | {"Veg Manchurian"}
SHOWS["sweet-1"] = {"Gulab Jamun"}
NEVER = ["grill-*", "spice-kitchen-*", "urban-cafe-*", "sweet-2/3/4 (jalebi)", "royal-indian-4", "tadka-north-indian-3/4"]

menu = collections.defaultdict(list)
for d in dishes: menu[d["restaurant_id"]].append(d)
cover = {}
kinds = collections.Counter()
for r in restaurants:
    rid = r["id"]
    on_menu = {base(d["name"]) for d in menu[rid]}
    assigned = file_key(rest_rows[rid]["image_path"])
    family = re.sub(r"-\d$", "", assigned)
    choice = None
    # The pack's own pick for this restaurant first, then the family's other pictures.
    for key in [assigned] + [f"{family}-{i}" for i in range(1, 5) if f"{family}-{i}" != assigned]:
        shown = SHOWS.get(key, set()) & on_menu
        if shown:
            choice = ("family", "r-" + key, sorted(shown)[0])
            break
    if not choice:
        top = sorted(menu[rid], key=lambda d: (-d["rating"], d["id"]))[0]
        choice = ("menu", dish_key[top["id"]], base(top["name"]))
    cover[rid] = choice
    kinds[choice[0]] += 1

# ---- images: only what is used ----
used = {k: ("dish", f"images/dishes/{k}.jpg") for k in set(dish_key.values())}
for k in ("paneer-tikka-1", "paneer-tikka-2"):  # the home page collage
    used[k] = ("dish", f"images/dishes/{k}.jpg")
for kind, key, _ in cover.values():
    if kind == "family":
        used[key] = ("restaurant", f"images/restaurants/{key[2:]}.jpg")
for key, (_, path) in sorted(used.items()):
    im = Image.open(os.path.join(PACK, path)).convert("RGB")
    for width in (400, 800):
        out = im if im.width <= width else im.resize((width, round(im.height * width / im.width)), Image.LANCZOS)
        out.save(os.path.join(ASSETS, f"{key}-{width}.jpg"), quality=80, optimize=True, progressive=True)

# ---- credits ----
credit_lines = {}
for line in open(os.path.join(PACK, "CREDITS.md"), encoding="utf8"):
    m = re.match(r"^- (.+?) ([a-z0-9-]+\.jpg): (.+?) (https?://\S+|None)(?: (\S+))?\s*$", line)
    if m:
        credit_lines[m.group(2)[:-4]] = (m.group(1), m.group(3), m.group(4), m.group(5))
def credit(key):
    pack_name = key[2:] if key.startswith("r-") else key
    label, lic, image_url, page = credit_lines[pack_name]
    free = re.match(r"^(Pexels|Unsplash) License", lic) is not None
    page = page if page and page != "None" else None
    return {"key": key, "subject": label, "licence": re.sub(r" \(free to use\)", "", lic) if free else "Licence unverified", "status": "free-licence" if free else "unverified", "source": page or image_url, "image": image_url}
credits = [credit(k) for k in sorted(used)]
json.dump(credits, open(os.path.join(ASSETS, "credits.json"), "w", encoding="utf8"), indent=1, ensure_ascii=False)

# ---- mapping module ----
keys = sorted(used)
index = {k: i for i, k in enumerate(keys)}
alt = {}
for k in keys:
    if k.startswith("r-"):
        continue
    alt[k] = next((b for b, s in slug_of_base.items() if s == re.sub(r"-\d$", "", k)), None) or {"paneer-tikka": "Paneer tikka"}[re.sub(r"-\d$", "", k)]
ids = sorted(dish_key)
assert ids == [f"D{n:04d}" for n in range(1, len(ids) + 1)], "dish IDs must be D0001.. in order"
rids = sorted(cover)
assert rids == [f"R{n:03d}" for n in range(1, len(rids) + 1)]
ts = f"""// GENERATED by web/scripts/build_food_images.py from the supplied image pack. Do not edit by hand.
// Presentation only: it maps official dish and restaurant IDs to pictures and changes no dataset value.

/** Every image that can be shown. A dish picture is named for its dish; "r-" pictures are restaurant-family pictures. */
export const IMAGE_KEYS: string[] = {json.dumps(keys)};

/** What a picture is of (a dish picture) shown as its alt text. */
export const IMAGE_ALT: Record<string, string> = {json.dumps(alt, ensure_ascii=False)};

/** Dish D0001, D0002, ... in order: an index into IMAGE_KEYS. */
export const DISH_IMAGE_INDEX: number[] = {json.dumps([index[dish_key[i]] for i in ids])};

/** Base dish name (without a size tag) -> the name its pictures start with, for a dish whose ID is not known. */
export const BASE_DISH_SLUG: Record<string, string> = {json.dumps(slug_of_base, ensure_ascii=False)};

/** Restaurant R001, R002, ... in order: [index into IMAGE_KEYS, dish on its menu that the picture shows]. */
export const RESTAURANT_COVER: [number, string][] = {json.dumps([[index[cover[r][1]], cover[r][2]] for r in rids], ensure_ascii=False)};
"""
open(os.path.join(WEB, "src", "food", "imageMap.generated.ts"), "w", encoding="utf8").write(ts)

print(f"dishes mapped by ID: {len(dish_key)}; distinct dish pictures: {len(set(dish_key.values()))}")
print(f"restaurants: {len(cover)} -> {dict(kinds)}  (family picture whose dish is on the menu / a dish from the menu)")
print(f"images written: {len(used)} x 2 sizes; free-licence {sum(c['status']=='free-licence' for c in credits)}, unverified {sum(c['status']=='unverified' for c in credits)}")
print("never used:", ", ".join(NEVER))
