import { useId, type ReactNode } from "react";
import { CategoryChips } from "../components/CategoryChips";
import { SearchInput } from "../components/SearchInput";
import { CITIES, CUISINES, DIET_OPTIONS, PRICE_OPTIONS, RATING_OPTIONS } from "../food/cuisines";
import type { DietFilter } from "../food/types";
import type { Filters as FilterState } from "./useDiscovery";

const ALL = "All";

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

type Props = { filters: FilterState; onChange: (next: Partial<FilterState>) => void; onReset: () => void; active: boolean };

export function FilterBar({ filters, onChange, onReset, active }: Props) {
  return (
    <div className="toolbar">
      <div className="toolbar-head">
        <h2>
          What are you <em>craving?</em>
        </h2>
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
        <Select
          label="Dish price"
          value={String(filters.maxDishPrice ?? "")}
          onChange={(value) => onChange({ maxDishPrice: value ? Number(value) : null })}
        >
          <option value="">Any</option>
          {PRICE_OPTIONS.map((price) => (
            <option key={price} value={price}>
              Up to ₹{price}
            </option>
          ))}
        </Select>
        <Select
          label="Rating"
          value={String(filters.minRating ?? "")}
          onChange={(value) => onChange({ minRating: value ? Number(value) : null })}
        >
          <option value="">Any</option>
          {RATING_OPTIONS.map((rating) => (
            <option key={rating} value={rating}>
              {rating.toFixed(1)} and up
            </option>
          ))}
        </Select>
        {active && (
          <button type="button" className="button button-quiet" onClick={onReset}>
            Clear filters
          </button>
        )}
      </div>

      <CategoryChips
        label="Cuisine"
        options={[ALL, ...CUISINES]}
        selected={filters.cuisine ?? ALL}
        onSelect={(option) => onChange({ cuisine: option === ALL ? null : option })}
      />
    </div>
  );
}
