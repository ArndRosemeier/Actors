import type { OutfitPreset } from "./catalog";

/**
 * Clothes of a near future with space flight (the tailored garments, AssetGenerator `tools/tailor`): a pressure
 * suit, ship crews, a fleet in pale green, people of bright cities, of a jungle colony and of a spaceport.
 */
export const NEAR_FUTURE_OUTFITS: OutfitPreset[] = [
  // Space suit
  {
    id: "space-suit", label: "Near future · Pressure suit",
    description: "Ready for the airlock: quilted pressure suit, hard chest shell with the life-support pack, gloves, helmet with lamps and clear visor.",
    garments: ["briefs", "suit-body", "suit-shell", "suit-gloves", "suit-cap", "suit-helmet", "suit-visor"], female: ["bra"],
  },
  {
    id: "space-suit-open", label: "Near future · Pressure suit, helmet off",
    description: "The same suit on board, before or after a walk outside: no helmet, no gloves, the soft cap with its headset still on.",
    garments: ["briefs", "suit-body", "suit-shell", "suit-cap"], female: ["bra"],
  },
  // Ship crews
  {
    id: "crew-pilot", label: "Near future · Pilot",
    description: "Pale blue flight coverall with a slanting zip and a webbing belt.",
    garments: ["briefs", "flight-coverall", "crew-boots"], female: ["bra"],
  },
  {
    id: "crew-engineer", label: "Near future · Ship's engineer",
    description: "Dark coverall with rolled sleeves, knee pads and a tool belt.",
    garments: ["briefs", "work-coverall", "crew-boots"], female: ["bra"],
  },
  {
    id: "crew-captain", label: "Near future · Captain",
    description: "A short jacket worn open over a fine pullover, narrow trousers, boots.",
    garments: ["briefs", "fine-knit", "crew-jacket", "slim-trousers", "crew-boots"], female: ["bra"],
  },
  {
    id: "crew-medic", label: "Near future · Medic",
    description: "White tunic to the hip, narrow grey trousers, light shoes.",
    garments: ["briefs", "medic-tunic", "slim-trousers", "street-shoes"], female: ["bra"],
    colors: { "slim-trousers": "#6f767b" },
  },
  {
    id: "crew-hand", label: "Near future · Deckhand",
    description: "Quilted vest over a shirt with pushed-up sleeves, field trousers, boots.",
    garments: ["briefs", "plain-shirt", "padded-vest", "cargo-trousers", "crew-boots"], female: ["bra"],
    colors: { "cargo-trousers": "#4a5057" },
  },
  // Fleet
  {
    id: "fleet-officer", label: "Near future · Fleet service dress",
    description: "Pale green tunic and pressed trousers, a belt embroidered in gold, black boots.",
    garments: ["briefs", "fleet-tunic", "fleet-trousers", "dress-boots"], female: ["bra"],
  },
  {
    id: "fleet-field", label: "Near future · Fleet field dress",
    description: "Field jacket with four pockets in the fleet's green, trousers and laced boots.",
    garments: ["briefs", "fleet-field-jacket", "fleet-trousers", "crew-boots"], female: ["bra"],
  },
  {
    id: "fleet-winter", label: "Near future · Fleet greatcoat",
    description: "Long winter coat with a gold belt over the service trousers.",
    garments: ["briefs", "fleet-greatcoat", "fleet-trousers", "dress-boots"], female: ["bra"],
  },
  // City
  {
    id: "city-coat", label: "Near future · City, wrapped coat",
    description: "A wide wrapped coat with a woven trim over a fine pullover.",
    garments: ["briefs", "fine-knit", "wrap-coat", "slim-trousers", "street-shoes"], female: ["bra"],
  },
  {
    id: "city-tunic", label: "Near future · City, linen tunic",
    description: "Loose green tunic tied with a rust-red sash over narrow trousers.",
    garments: ["briefs", "wrap-tunic", "slim-trousers", "street-shoes"], female: ["bra"],
    colors: { "slim-trousers": "#57504a" },
  },
  {
    id: "city-jacket", label: "Near future · City, collarless jacket",
    description: "Plain brown jacket worn open over a light shirt.",
    garments: ["briefs", "plain-shirt", "collarless-jacket", "slim-trousers", "street-shoes"], female: ["bra"],
  },
  {
    id: "city-shell", label: "Near future · City, weather jacket",
    description: "Light green weather jacket over a pullover, for a walk or the way to work.",
    garments: ["briefs", "fine-knit", "shell-jacket", "slim-trousers", "street-shoes"], female: ["bra"],
  },
  {
    id: "city-office", label: "Near future · City, office",
    description: "Blazer without lapels over a fine pullover, pressed trousers, black boots.",
    garments: ["briefs", "fine-knit", "plain-blazer", "slim-trousers", "dress-boots"], female: ["bra"],
    colors: { "slim-trousers": "#2b3040" },
  },
  {
    id: "city-dress", label: "Near future · City, long dress",
    description: "Long plum dress with a full, folded skirt.",
    garments: ["briefs", "long-dress", "dress-boots"], female: ["bra"], gender: "female",
  },
  // Jungle colony
  {
    id: "jungle-scout", label: "Near future · Jungle scout",
    description: "Airy field jacket with a chest harness, field trousers, boots with gaiters, a wide hat.",
    garments: ["briefs", "plain-shirt", "jungle-jacket", "jungle-trousers", "field-boots", "field-hat"], female: ["bra"],
  },
  {
    id: "jungle-settler", label: "Near future · Jungle settler",
    description: "Shirt with pushed-up sleeves, field trousers and gaiters, for work between two rains.",
    garments: ["briefs", "plain-shirt", "jungle-trousers", "field-boots"], female: ["bra"],
  },
  {
    id: "jungle-rain", label: "Near future · Jungle rain",
    description: "Long rain jacket, field trousers, boots with gaiters, hat.",
    garments: ["briefs", "rain-shell", "jungle-trousers", "field-boots", "field-hat"], female: ["bra"],
  },
  // Spaceport and workshops
  {
    id: "port-crew", label: "Near future · Ground crew",
    description: "Signal jacket with bright bands, field trousers in grey, laced boots.",
    garments: ["briefs", "port-jacket", "cargo-trousers", "crew-boots"], female: ["bra"],
    colors: { "cargo-trousers": "#50565c" },
  },
  {
    id: "workshop", label: "Near future · Workshop",
    description: "An apron over a shirt with pushed-up sleeves: workshops, kitchens, gardens.",
    garments: ["briefs", "plain-shirt", "craft-apron", "slim-trousers", "crew-boots"], female: ["bra"],
  },
];
