# Google Places in apps: "places": true

Places API (New) with no key of the founder's: search, nearby, details, autocomplete and photos (places.googleapis.com/v1 only). Worker apps, with the founder's saved card.

```js
const res = await fetch("https://places.googleapis.com/v1/places:searchText", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-Goog-Api-Key": env.GOOGLE_MAPS_API_KEY,
    "X-Goog-FieldMask": "places.id,places.displayName,places.formattedAddress,places.websiteUri" },
  body: JSON.stringify({ textQuery: "bakery in Utrecht" })
});
const { places } = await res.json();
```

- Costs: Google's price + 10%, per call, from the company's budget. The field mask sets the price, so ask only for what the page shows: ids only are free, a name and address about $0.035 a search, phone, website, rating or opening hours about $0.039, reviews about $0.044; details $0.006 to $0.028, a photo $0.008, autocomplete $0.003 a request. The mask is required; a field Google's price list doesn't name costs the most. At most 60 calls a minute per app, $10 a day per company. `appLogs` shows the calls per SKU, `appUsage` the cost.
- Google's terms: store only place_id; look the rest up when you show it; show Google's attribution ("Google Maps" next to the results, and each place's attributions). No bulk lookups or scraping.
