/**
 * Canonical JSON parameter schemas for the 7 opt-in Radient Maps tools.
 * Derived from the pinned cross-client toolkit deliverable (openai-maps-function-tools.json)
 * and aligned with Addendum P2 param pins: `nearby.rank`, `geocode.kind`
 * (`"address"|"location"`), and `staticmap.size`/`route` object overlay.
 * Published parameter contracts shared with LLM function-calling tool lists and
 * the server. `additionalProperties: false` describes the closed contract
 * enforced by schema-validating consumers (DSH tool validation and the
 * `agent-server` Maps wrapper). The thin client helpers in `maps.js` do not run
 * JSON-Schema validation locally: they enforce an exact tool-name allowlist, a
 * 32 KiB request byte cap, HTTPS/loopback origin policy, per-op timeouts and
 * bounded responses, and rely on `agent-server` for parameter validation.
 */

export const MAPS_PARAMETER_SCHEMAS = Object.freeze({
  maps_nearby: Object.freeze({
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "near": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "lat": {
            "type": "number",
            "minimum": -90,
            "maximum": 90
          },
          "lng": {
            "type": "number",
            "minimum": -180,
            "maximum": 180
          }
        },
        "required": [
          "lat",
          "lng"
        ],
        "description": "Search center latitude/longitude. To search around a place_id or place name, first resolve it with maps_geocode (or maps_place_details location) and pass lat/lng here."
      },
      "radius_m": {
        "type": "integer",
        "minimum": 50,
        "maximum": 50000,
        "description": "Search radius in meters (default 1500)."
      },
      "limit": {
        "type": "integer",
        "minimum": 1,
        "maximum": 10,
        "description": "Maximum places to return (default 5, max 10). Passed directly to Google."
      },
      "detail": {
        "type": "string",
        "enum": [
          "basic",
          "rich"
        ],
        "description": "'basic' $0.032 (name, address, type, maps_uri) or 'rich' $0.035 (+rating, review_count, price_level, open_now). Default basic."
      },
      "rank": {
        "type": "string",
        "enum": [
          "DISTANCE",
          "POPULARITY"
        ],
        "description": "Google rankPreference. Default POPULARITY (Google default); pass DISTANCE for closest/nearest."
      },
      "included_types": {
        "type": "array",
        "maxItems": 10,
        "items": {
          "type": "string",
          "pattern": "^[a-z_]{2,40}$"
        },
        "description": "Google Table A includedTypes filter (e.g. ['restaurant'], ['cafe'])."
      },
      "excluded_types": {
        "type": "array",
        "maxItems": 10,
        "items": {
          "type": "string",
          "pattern": "^[a-z_]{2,40}$"
        },
        "description": "Google Table A excludedTypes filter (must not overlap included_types)."
      },
      "include_travel_times": {
        "type": "boolean",
        "description": "Also compute travel time/distance from origin via Matrix (forces limit<=5; bills matrix elements). Default false."
      },
      "travel_mode": {
        "type": "string",
        "enum": [
          "DRIVE",
          "WALK",
          "BICYCLE",
          "TRANSIT"
        ],
        "description": "Travel mode used when include_travel_times=true (default DRIVE)."
      },
      "traffic": {
        "type": "boolean",
        "description": "Live DRIVE traffic for travel times (DRIVE only, $0.010/element vs $0.005). Default false."
      },
      "language": {
        "type": "string",
        "description": "BCP-47 language code (e.g. 'en')."
      },
      "region": {
        "type": "string",
        "description": "CLDR 2-letter region code (e.g. 'CA', 'US')."
      }
    },
    "required": [
      "near"
    ]
  }),
  maps_search: Object.freeze({
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "text_query": {
        "type": "string",
        "minLength": 1,
        "maxLength": 256,
        "description": "Search text (max 256 chars), e.g. 'ramen near Union Station'."
      },
      "near": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "lat": {
            "type": "number",
            "minimum": -90,
            "maximum": 90
          },
          "lng": {
            "type": "number",
            "minimum": -180,
            "maximum": 180
          }
        },
        "required": [
          "lat",
          "lng"
        ],
        "description": "Optional {lat,lng} center for locationBias/locationRestriction."
      },
      "radius_m": {
        "type": "integer",
        "minimum": 50,
        "maximum": 50000,
        "description": "Circle radius in meters (default 5000; used when near supplied)."
      },
      "location_restriction": {
        "type": "boolean",
        "description": "true = hard circle restriction (only inside circle), false = soft locationBias. Default false."
      },
      "included_type": {
        "type": "string",
        "pattern": "^[a-z_]{2,40}$",
        "description": "Optional single Google Table A type (e.g. 'restaurant', 'cafe')."
      },
      "open_now": {
        "type": "boolean",
        "description": "Filter to places open now via Google request filter (stays on $0.032 basic). Default false."
      },
      "min_rating": {
        "type": "number",
        "minimum": 0,
        "maximum": 5,
        "description": "Minimum Google rating filter (0..5, request-side — stays on $0.032)."
      },
      "price_levels": {
        "type": "array",
        "maxItems": 4,
        "items": {
          "type": "string",
          "enum": [
            "PRICE_LEVEL_FREE",
            "PRICE_LEVEL_INEXPENSIVE",
            "PRICE_LEVEL_MODERATE",
            "PRICE_LEVEL_EXPENSIVE",
            "PRICE_LEVEL_VERY_EXPENSIVE"
          ]
        },
        "description": "Price level request filter values."
      },
      "detail": {
        "type": "string",
        "enum": [
          "basic",
          "rich"
        ],
        "description": "'basic' ($0.032, default) or 'rich' ($0.035 adds rating, review_count, price_level, open_now fields)."
      },
      "limit": {
        "type": "integer",
        "minimum": 1,
        "maximum": 10,
        "description": "Max results (default 5, max 10; maps to Google pageSize directly)."
      },
      "rank": {
        "type": "string",
        "enum": [
          "RELEVANCE",
          "DISTANCE"
        ],
        "description": "rankPreference (default RELEVANCE; DISTANCE sorts by straight-line distance to near)."
      },
      "language": {
        "type": "string",
        "description": "BCP-47 language code."
      },
      "region": {
        "type": "string",
        "description": "CLDR 2-letter region code."
      }
    },
    "required": [
      "text_query"
    ]
  }),
  maps_place_details: Object.freeze({
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "place_id": {
        "type": "string",
        "minLength": 1,
        "maxLength": 128,
        "pattern": "^[A-Za-z0-9_:-]+$",
        "description": "Google place_id."
      },
      "detail": {
        "type": "string",
        "enum": [
          "address",
          "pro",
          "rich"
        ],
        "description": "'address' $0.005 (address only — NO place name), 'pro' $0.017 (default, with name), 'rich' $0.020 (adds rating, open_now, phone, website)."
      },
      "language": {
        "type": "string",
        "description": "BCP-47 language code."
      },
      "region": {
        "type": "string",
        "description": "CLDR 2-letter region code."
      }
    },
    "required": [
      "place_id"
    ]
  }),
  maps_route_eta: Object.freeze({
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "origin": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "lat": {
            "type": "number",
            "minimum": -90,
            "maximum": 90,
            "description": "Latitude (-90..90). Must accompany lng."
          },
          "lng": {
            "type": "number",
            "minimum": -180,
            "maximum": 180,
            "description": "Longitude (-180..180). Must accompany lat."
          },
          "place_id": {
            "type": "string",
            "maxLength": 128,
            "pattern": "^[A-Za-z0-9_:-]+$",
            "description": "Google place_id (alternative to lat/lng or address)."
          },
          "address": {
            "type": "string",
            "maxLength": 256,
            "description": "Street address or landmark string geocoded natively by Routes (no separate Geocoding call)."
          }
        },
        "description": "Route start. Provide exactly one form: {lat,lng} together, {place_id}, or {address} (others omitted)."
      },
      "destination": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "lat": {
            "type": "number",
            "minimum": -90,
            "maximum": 90,
            "description": "Latitude (-90..90). Must accompany lng."
          },
          "lng": {
            "type": "number",
            "minimum": -180,
            "maximum": 180,
            "description": "Longitude (-180..180). Must accompany lat."
          },
          "place_id": {
            "type": "string",
            "maxLength": 128,
            "pattern": "^[A-Za-z0-9_:-]+$",
            "description": "Google place_id (alternative to lat/lng or address)."
          },
          "address": {
            "type": "string",
            "maxLength": 256,
            "description": "Street address or landmark string geocoded natively by Routes (no separate Geocoding call)."
          }
        },
        "description": "Route end. Provide exactly one form: {lat,lng} together, {place_id}, or {address} (others omitted)."
      },
      "modes": {
        "type": "array",
        "minItems": 1,
        "maxItems": 4,
        "items": {
          "type": "string",
          "enum": [
            "DRIVE",
            "WALK",
            "BICYCLE",
            "TRANSIT"
          ]
        },
        "description": "Unique travel modes to compare (default ['DRIVE']; each mode bills separately)."
      },
      "traffic": {
        "type": "boolean",
        "description": "true = live traffic duration via TRAFFIC_AWARE on DRIVE only ($0.010 vs $0.005; rejected on non-DRIVE). Default false."
      },
      "intermediate_waypoints": {
        "type": "array",
        "maxItems": 10,
        "items": {
          "type": "object",
          "additionalProperties": false,
          "properties": {
            "lat": {
              "type": "number",
              "minimum": -90,
              "maximum": 90,
              "description": "Latitude (-90..90). Must accompany lng."
            },
            "lng": {
              "type": "number",
              "minimum": -180,
              "maximum": 180,
              "description": "Longitude (-180..180). Must accompany lat."
            },
            "place_id": {
              "type": "string",
              "maxLength": 128,
              "pattern": "^[A-Za-z0-9_:-]+$",
              "description": "Google place_id (alternative to lat/lng or address)."
            },
            "address": {
              "type": "string",
              "maxLength": 256,
              "description": "Street address or landmark string geocoded natively by Routes (no separate Geocoding call)."
            }
          },
          "description": "Intermediate stop. Provide exactly one form: {lat,lng} together, {place_id}, or {address} (others omitted)."
        },
        "description": "Optional intermediate stops (max 10 stays Essentials; not allowed when modes includes TRANSIT)."
      },
      "language": {
        "type": "string",
        "description": "BCP-47 language code."
      },
      "region": {
        "type": "string",
        "description": "CLDR 2-letter region code."
      }
    },
    "required": [
      "origin",
      "destination"
    ]
  }),
  maps_route_matrix: Object.freeze({
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "origins": {
        "type": "array",
        "minItems": 1,
        "maxItems": 25,
        "items": {
          "type": "object",
          "additionalProperties": false,
          "properties": {
            "lat": {
              "type": "number",
              "minimum": -90,
              "maximum": 90,
              "description": "Latitude (-90..90). Must accompany lng."
            },
            "lng": {
              "type": "number",
              "minimum": -180,
              "maximum": 180,
              "description": "Longitude (-180..180). Must accompany lat."
            },
            "place_id": {
              "type": "string",
              "maxLength": 128,
              "pattern": "^[A-Za-z0-9_:-]+$",
              "description": "Google place_id (alternative to lat/lng or address)."
            },
            "address": {
              "type": "string",
              "maxLength": 256,
              "description": "Street address or landmark string geocoded natively by Routes (no separate Geocoding call)."
            }
          },
          "description": "Origin. Provide exactly one form: {lat,lng} together, {place_id}, or {address} (others omitted)."
        },
        "description": "1..25 origins (origins*destinations <= 25)."
      },
      "destinations": {
        "type": "array",
        "minItems": 1,
        "maxItems": 25,
        "items": {
          "type": "object",
          "additionalProperties": false,
          "properties": {
            "lat": {
              "type": "number",
              "minimum": -90,
              "maximum": 90,
              "description": "Latitude (-90..90). Must accompany lng."
            },
            "lng": {
              "type": "number",
              "minimum": -180,
              "maximum": 180,
              "description": "Longitude (-180..180). Must accompany lat."
            },
            "place_id": {
              "type": "string",
              "maxLength": 128,
              "pattern": "^[A-Za-z0-9_:-]+$",
              "description": "Google place_id (alternative to lat/lng or address)."
            },
            "address": {
              "type": "string",
              "maxLength": 256,
              "description": "Street address or landmark string geocoded natively by Routes (no separate Geocoding call)."
            }
          },
          "description": "Destination. Provide exactly one form: {lat,lng} together, {place_id}, or {address} (others omitted)."
        },
        "description": "1..25 destinations (origins*destinations <= 25)."
      },
      "travel_mode": {
        "type": "string",
        "enum": [
          "DRIVE",
          "WALK",
          "BICYCLE",
          "TRANSIT"
        ],
        "description": "Travel mode for matrix (default DRIVE)."
      },
      "traffic": {
        "type": "boolean",
        "description": "Live DRIVE traffic (DRIVE only; $0.010/element vs $0.005). Default false."
      },
      "language": {
        "type": "string",
        "description": "BCP-47 language code."
      },
      "region": {
        "type": "string",
        "description": "CLDR 2-letter region code."
      }
    },
    "required": [
      "origins",
      "destinations"
    ]
  }),
  maps_geocode: Object.freeze({
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "kind": {
        "type": "string",
        "enum": [
          "address",
          "location"
        ],
        "description": "'address' (forward, requires address) or 'location' (reverse, requires lat+lng)."
      },
      "address": {
        "type": "string",
        "minLength": 3,
        "maxLength": 256,
        "description": "Address or landmark string (required for kind='address')."
      },
      "lat": {
        "type": "number",
        "minimum": -90,
        "maximum": 90,
        "description": "Latitude (required for kind='location')."
      },
      "lng": {
        "type": "number",
        "minimum": -180,
        "maximum": 180,
        "description": "Longitude (required for kind='location')."
      },
      "limit": {
        "type": "integer",
        "minimum": 1,
        "maximum": 5,
        "description": "Max results to return in Google order (default 1; max 5 forward, max 3 reverse)."
      },
      "types": {
        "type": "array",
        "maxItems": 5,
        "items": {
          "type": "string",
          "pattern": "^[a-z_]{2,40}$"
        },
        "description": "Optional reverse-geocode result type filter (e.g. ['locality']) — reverse only."
      },
      "language": {
        "type": "string",
        "description": "BCP-47 language code."
      },
      "region": {
        "type": "string",
        "description": "CLDR 2-letter region code."
      }
    },
    "required": [
      "kind"
    ]
  }),
  maps_static_map: Object.freeze({
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "size": {
        "type": "string",
        "enum": [
          "compact",
          "card",
          "wide"
        ],
        "description": "PNG preset (scale=2 output): compact 720x360, card 960x520 (default), wide 1280x600."
      },
      "markers": {
        "type": "array",
        "maxItems": 8,
        "items": {
          "type": "object",
          "additionalProperties": false,
          "properties": {
            "lat": {
              "type": "number",
              "minimum": -90,
              "maximum": 90
            },
            "lng": {
              "type": "number",
              "minimum": -180,
              "maximum": 180
            },
            "color": {
              "type": "string",
              "pattern": "^(red|blue|green|purple|orange|yellow|black|white|brown|gray|0x[0-9A-Fa-f]{6})$"
            },
            "label": {
              "type": "string",
              "pattern": "^[A-Z0-9]$"
            }
          },
          "required": [
            "lat",
            "lng"
          ]
        },
        "description": "Up to 8 pins (max 8 markers on wrapper)."
      },
      "center": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "lat": {
            "type": "number",
            "minimum": -90,
            "maximum": 90
          },
          "lng": {
            "type": "number",
            "minimum": -180,
            "maximum": 180
          }
        },
        "required": [
          "lat",
          "lng"
        ],
        "description": "Map center {lat,lng} (pair with zoom)."
      },
      "zoom": {
        "type": "integer",
        "minimum": 1,
        "maximum": 20,
        "description": "Map zoom level 1..20 (use with center)."
      },
      "route": {
        "type": "object",
        "additionalProperties": false,
        "properties": {
          "origin": {
            "type": "object",
            "additionalProperties": false,
            "properties": {
              "lat": {
                "type": "number",
                "minimum": -90,
                "maximum": 90,
                "description": "Latitude (-90..90). Must accompany lng."
              },
              "lng": {
                "type": "number",
                "minimum": -180,
                "maximum": 180,
                "description": "Longitude (-180..180). Must accompany lat."
              },
              "place_id": {
                "type": "string",
                "maxLength": 128,
                "pattern": "^[A-Za-z0-9_:-]+$",
                "description": "Google place_id (alternative to lat/lng or address)."
              },
              "address": {
                "type": "string",
                "maxLength": 256,
                "description": "Street address or landmark string geocoded natively by Routes (no separate Geocoding call)."
              }
            },
            "description": "Route origin for polyline. Provide lat+lng, place_id, or address."
          },
          "destination": {
            "type": "object",
            "additionalProperties": false,
            "properties": {
              "lat": {
                "type": "number",
                "minimum": -90,
                "maximum": 90,
                "description": "Latitude (-90..90). Must accompany lng."
              },
              "lng": {
                "type": "number",
                "minimum": -180,
                "maximum": 180,
                "description": "Longitude (-180..180). Must accompany lat."
              },
              "place_id": {
                "type": "string",
                "maxLength": 128,
                "pattern": "^[A-Za-z0-9_:-]+$",
                "description": "Google place_id (alternative to lat/lng or address)."
              },
              "address": {
                "type": "string",
                "maxLength": 256,
                "description": "Street address or landmark string geocoded natively by Routes (no separate Geocoding call)."
              }
            },
            "description": "Route destination for polyline. Provide lat+lng, place_id, or address."
          },
          "travel_mode": {
            "type": "string",
            "enum": [
              "DRIVE",
              "WALK",
              "BICYCLE",
              "TRANSIT"
            ]
          }
        },
        "required": [
          "origin",
          "destination"
        ],
        "description": "Optional route polyline overlay (adds one $0.005 Routes Essentials call)."
      },
      "language": {
        "type": "string",
        "description": "BCP-47 map label language code."
      },
      "region": {
        "type": "string",
        "description": "CLDR 2-letter region code."
      }
    }
  }),
})
