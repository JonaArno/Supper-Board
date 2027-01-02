# Data model

The board keeps everything in its artifact database: JSON documents grouped into collections. The page, the scheduled tasks, and you (through Claude) all read and write the same documents. Dates are local `YYYY-MM-DD` strings.

## Collections

### `meals`: the live two-week plan
One document per night.

| Field | Type | Notes |
|---|---|---|
| `date` | string | `2026-10-05` |
| `kind` | `"cook"` \| `"leftovers"` \| `"flex"` | Drives the colored chip and the "cook night 2 of 3" count |
| `title` | string | "Chicken fajitas" |
| `details` | string | One line under the title |
| `recipe` | object | `{serves, time, oven?, protein?, kcal?, ingredients: [], steps: [], tip}`. `protein` (grams) and `kcal` are per portion: `{veg, meat}`, where `meat` is the total including the meat add-on. Meat add-on ingredients start with "Meat add-on:" |
| `from` | string | Leftover nights only: the id of the cook meal, which links to its recipe |
| `thaw` | string | Optional. What to move from freezer to fridge **the night before**, e.g. "the chicken breast (about 900 g)" |
| `thawDone` | bool | Set when someone taps "Done, it's in the fridge" |
| `rating` | 0–5 | Set from the stars |
| `swapOut` | bool | Draft meals only: "Replace this meal" |

### `draft`
The proposed next plan, in the same shape as `meals`. The Tuesday task writes it, you review it, and it becomes `meals` once it starts.

### `lunches`
Lunch ideas, not tied to a date: the household makes whichever fits what's in the fridge. Shown in the Lunch section of the Ideas tab, sorted by `order`.

| Field | Type | Notes |
|---|---|---|
| `title` | string | "Chickpea and feta power box" |
| `details` | string | One line shown in the recipe sheet |
| `tags` | string[] | Short labels such as "packable", "uses leftovers" |
| `order` | number | Sort position within its section |
| `recipe` | object | Same shape as a meal's recipe, including `protein` |

### `breakfasts`
High-protein breakfast ideas, in the same shape as `lunches`. Shown in the Breakfast section at the top of the Ideas tab, sorted by `order`. Favourites of these get `kind: "breakfast"`.

### `favorites`
Recipes saved with the heart button, shown on the Favourites tab. Each is a copy, so it survives the meal moving to `history`. The document id is `fav-` plus the source id.

| Field | Type | Notes |
|---|---|---|
| `title`, `details`, `tags`, `recipe` | | Copied from the meal or lunch when it was saved |
| `kind` | `"dinner"` \| `"lunch"` | Where it came from |
| `sourceId` | string | The meal or lunch id; notes on a favourite are stored against this id |
| `at` | string | When it was saved |

### `history`
Past meals, kept so ratings add up across plans.

### `notes`
`{meal: <meal id>, text, at}`, for example "try with angel hair next time."

### `ideas`
`{text, at}`: requests for the next plan, like "more fish" or "busy week of the 20th."

### `grocery`
`{text, at}`: quick additions for the next order.

### `staples`
`{name, group, status, order}`. `status` is `"have"`, `"low"`, or `"unknown"`. "Low" adds the item to the next order.

### `freezer`
`{name, forMeal, at}`: what's in the freezer and what it's for.

### `plan` (two documents)

**`plan/current`**

| Field | Notes |
|---|---|
| `start`, `end` | Range of the live plan |
| `guidelines` | Household food rules, which the planner reads every time |
| `status` | `active` → `drafted` → `approved` → `list_ready` → `ordered` |
| `pickup` | e.g. "Sun Oct 11, afternoon" |
| `statusNote` | One-line note shown in the banner, e.g. "38 items. Not approved yet." |

**`plan/draft`**

| Field | Notes |
|---|---|
| `start`, `end`, `pickup` | The next plan's range and pickup |
| `summary` | What's new and what's returning |
| `prep` | "Freeze on arrival: …" |
| `groceries` | `[{section, items: []}]` |
| `orderText` | The final paste-ready list, written Thursday |
| `orderDocUrl` | Link to the Google Doc copy |
| `included` | `{grocery: [ids], staples: [ids]}`, cleared when you tap "I placed the order" |

## Status flow

```mermaid
stateDiagram-v2
  [*] --> active
  active --> drafted: Tuesday task writes draft
  drafted --> approved: you tap Approve
  drafted --> list_ready: Thursday task (not approved yet)
  approved --> list_ready: Thursday task builds list
  list_ready --> ordered: you tap "I placed the order"
  ordered --> active: next Tuesday, draft becomes the live plan
```
