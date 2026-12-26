import { useId, type ReactNode } from "react";
import { FoodImage } from "../components/FoodImage";
import { SearchInput } from "../components/SearchInput";
import { CITIES, CUISINES, CUISINE_PHOTO, DIET_OPTIONS, PRICE_OPTIONS, RATING_OPTIONS } from "../food/cuisines";
import type { DietFilter } from "../food/types";
import type { Filters as FilterState } from "./useDiscovery";

function Select({ label, value, onChange, children }: { label: string; value: string; onChange: (v: string) => void; children: ReactNode }) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <select id={id} value={value} onChange={(event) => onChange(event.target.value)}>
        {children}
      </select>
    </div>
  );
}

type Props = { filters: FilterState; onChange: (next: Partial<FilterState>) => void; onReset: () => void; active: boolean; count?: string };

/** The controls stay under the top bar while the results scroll. */
export function FilterBar({ filters, onChange, onReset, active, count }: Props) {
  return (
    <div className="toolbar">
      <div className="toolbar-search">
        <SearchInput
          label="Search restaurants and dishes"
          placeholder="Search dishes or restaurants"
          value={filters.q}
          onChange={(q) => onChange({ q })}
        />
      </div>
      <div className="filters">
        <Select label="City" value={filters.city} onChange={(city) => onChange({ city })}>
          {CITIES.map((city) => (
            <option key={city}>{city}</option>
          ))}
        </Select>
        <Select label="Diet" value={filters.diet ?? ""} onChange={(diet) => onChange({ diet: (diet || null) as DietFilter | null })}>
          <option value="">Any</option>
          {DIET_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </Select>
        <Select label="Dish price" value={String(filters.maxDishPrice ?? "")} onChange={(value) => onChange({ maxDishPrice: value ? Number(value) : null })}>
          <option value="">Any</option>
          {PRICE_OPTIONS.map((price) => (
            <option key={price} value={price}>
              Up to ₹{price}
            </option>
          ))}
        </Select>
        <Select label="Rating" value={String(filters.minRating ?? "")} onChange={(value) => onChange({ minRating: value ? Number(value) : null })}>
          <option value="">Any</option>
          {RATING_OPTIONS.map((rating) => (
            <option key={rating} value={rating}>
              {rating.toFixed(1)} and up
            </option>
          ))}
        </Select>
      </div>
      <div className="toolbar-end">
        {count && (
          <p className="result-count" role="status">
            {count}
          </p>
        )}
        {active && (
          <button type="button" className="button button-quiet small" onClick={onReset}>
            Clear filters
          </button>
        )}
      </div>
    </div>
  );
}

const ALL = "All";

/**
 * Round pictures for the cuisines. A picture is of one well-known dish of that cuisine, drawn small;
 * cuisines without one show their initials instead.
 */
export function CategoryStrip({ selected, onSelect }: { selected: string | null; onSelect: (cuisine: string | null) => void }) {
  return (
    <div className="category-strip" role="group" aria-label="Cuisine">
      {[ALL, ...CUISINES].map((option) => (
        <button key={option} type="button" className="category" aria-pressed={option === (selected ?? ALL)} onClick={() => onSelect(option === ALL ? null : option)}>
          <span className="category-circle" aria-hidden="true">
            {option === ALL ? <span className="category-all">All</span> : <FoodImage photo={CUISINE_PHOTO[option]} label={option} decorative sizes="72px" />}
          </span>
          <span className="category-name">{option}</span>
        </button>
      ))}
    </div>
  );
}
