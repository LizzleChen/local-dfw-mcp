/**
 * Ported from local-austin-mcp (github.com/mindwear-capitian/local-austin-mcp)
 * Copyright Ed Neuhaus / Neuhaus Realty Group LLC. Apache License 2.0.
 * Changes for local-dfw-mcp: Zone X interpretation reads ZONE_SUBTY instead of SFHA_TF;
 * a blank SFHA_TF falls back to the zone; AO/AH get their own interpretation.
 * See LICENSE and NOTICE in the repository root.
 *
 * FEMA NFHL flood-zone client: geocode address (Census) -> spatial point query
 * against FEMA NFHL Layer 28 (Flood Hazard Zones).
 */

import { currentSignal } from "./request-context.js";
import { withLimit } from "./semaphore.js";
import { cached } from "./cache.js";

const GEOCODE_TTL_MS = 24 * 60 * 60 * 1000;
const FLOOD_TTL_MS = 24 * 60 * 60 * 1000;

const NFHL_LAYER = 28;
const NFHL_BASE =
  "https://hazards.fema.gov/arcgis/rest/services/public/NFHL/MapServer";
const CENSUS_GEOCODER =
  "https://geocoding.geo.census.gov/geocoder/locations/onelineaddress";

export async function geocodeAddress(oneLineAddress) {
  if (!oneLineAddress || oneLineAddress.trim().length < 3) {
    throw new Error("geocodeAddress requires an address string");
  }
  const norm = oneLineAddress.trim().toLowerCase().replace(/\s+/g, " ");
  return cached(`geocode:${norm}`, GEOCODE_TTL_MS, async () => {
    const url = new URL(CENSUS_GEOCODER);
    url.searchParams.set("address", oneLineAddress);
    url.searchParams.set("benchmark", "Public_AR_Current");
    url.searchParams.set("format", "json");

    const res = await withLimit("census", () =>
      fetch(url, { headers: { Accept: "application/json" }, signal: currentSignal() })
    );
    if (!res.ok) {
      throw new Error(`Census geocoder failed: ${res.status} ${res.statusText}`);
    }
    const data = await res.json();
    const match = data?.result?.addressMatches?.[0];
    if (!match) return null;

    return {
      longitude: match.coordinates?.x ?? null,
      latitude: match.coordinates?.y ?? null,
      matched_address: match.matchedAddress ?? null,
      zip: match.addressComponents?.zip ?? null,
      city: match.addressComponents?.city ?? null,
      state: match.addressComponents?.state ?? null,
      tiger_line_id: match.tigerLine?.tigerLineId ?? null,
    };
  });
}

export async function floodZoneAtPoint(longitude, latitude) {
  if (
    typeof longitude !== "number" ||
    typeof latitude !== "number" ||
    !Number.isFinite(longitude) ||
    !Number.isFinite(latitude)
  ) {
    throw new Error("floodZoneAtPoint requires numeric longitude and latitude");
  }

  const lngKey = longitude.toFixed(4);
  const latKey = latitude.toFixed(4);
  return cached(`nfhl:${lngKey},${latKey}`, FLOOD_TTL_MS, async () => {
    return floodZoneAtPointUncached(longitude, latitude);
  });
}

async function floodZoneAtPointUncached(longitude, latitude) {
  const url = new URL(`${NFHL_BASE}/${NFHL_LAYER}/query`);
  url.searchParams.set("geometry", `${longitude},${latitude}`);
  url.searchParams.set("geometryType", "esriGeometryPoint");
  url.searchParams.set("inSR", "4326");
  url.searchParams.set("spatialRel", "esriSpatialRelIntersects");
  url.searchParams.set(
    "outFields",
    "FLD_ZONE,ZONE_SUBTY,STATIC_BFE,DEPTH,SFHA_TF,DFIRM_ID"
  );
  url.searchParams.set("returnGeometry", "false");
  url.searchParams.set("f", "json");

  const res = await withLimit("fema", () =>
    fetch(url, { headers: { Accept: "application/json" }, signal: currentSignal() })
  );
  if (!res.ok) {
    throw new Error(`FEMA NFHL query failed: ${res.status} ${res.statusText}`);
  }
  const data = await res.json();
  if (data.error) {
    throw new Error(`FEMA NFHL error: ${JSON.stringify(data.error).slice(0, 200)}`);
  }
  const feature = data?.features?.[0];
  if (!feature) {
    return null;
  }

  const a = feature.attributes ?? {};
  const fld = a.FLD_ZONE ?? null;
  const sfha = isSfha(fld, a.SFHA_TF);
  return {
    flood_zone: fld,
    zone_subtype: a.ZONE_SUBTY || null,
    in_sfha: sfha,
    static_bfe: nullSentinel(a.STATIC_BFE),
    depth: nullSentinel(a.DEPTH),
    dfirm_id: a.DFIRM_ID ?? null,
    interpretation: interpretZone(fld, sfha, a.ZONE_SUBTY),
    source: "FEMA NFHL Layer 28 (Flood Hazard Zones)",
    source_url: `${NFHL_BASE}/${NFHL_LAYER}`,
  };
}

function nullSentinel(v) {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  if (n === -9999 || n === -9999.0) return null;
  return n;
}

/**
 * FEMA leaves SFHA_TF blank on some polygons, Zone AE included. A and V zones
 * are SFHAs by definition, so a blank flag follows the zone instead of "no".
 */
function isSfha(zone, flag) {
  const f = (flag ?? "").trim().toUpperCase();
  if (f === "T") return true;
  if (f === "F") return false;
  return /^[AV]/i.test(zone ?? "");
}

function interpretZone(zone, inSfha, subtype) {
  if (!zone) return "Unknown -- no FEMA NFHL feature at this point.";
  const z = zone.toUpperCase();
  // Before the general A check, which would also match AO and AH.
  if (z.startsWith("AO") || z.startsWith("AH")) {
    return (
      "Zone AO/AH -- shallow flooding (sheet flow / ponding). 1% annual " +
      "chance. Federally backed mortgages REQUIRE flood insurance."
    );
  }
  if (z === "A" || z === "AE" || z.startsWith("A")) {
    return (
      "Zone A/AE -- 1% annual-chance flood (100-year) HIGH RISK. " +
      "Federally backed mortgages REQUIRE flood insurance."
    );
  }
  if (z === "V" || z === "VE" || z.startsWith("V")) {
    return (
      "Zone V/VE -- coastal high-hazard with wave action. Federally " +
      "backed mortgages REQUIRE flood insurance. Highest risk tier."
    );
  }
  if (z === "X" || z === "X500") {
    return interpretZoneX(z, subtype);
  }
  if (z === "D") {
    return "Zone D -- undetermined risk. FEMA has not studied this area.";
  }
  return `Zone ${zone}${inSfha ? " (in SFHA)" : ""}.`;
}

/**
 * Zone X covers both moderate (shaded) and minimal (unshaded) hazard, and only
 * ZONE_SUBTY tells them apart: SFHA_TF is "F" for both. Minimal hazard is
 * claimed only when FEMA says so; anything unrecognized is quoted as-is.
 */
function interpretZoneX(zone, subtype) {
  const sub = (subtype ?? "").trim().toUpperCase();
  const recommended = "Insurance not federally required but recommended.";

  if (sub === "AREA OF MINIMAL FLOOD HAZARD") {
    return (
      "Zone X -- minimal flood hazard. Outside the 1% and 0.2% annual-chance " +
      "floodplains. Insurance NOT federally required."
    );
  }
  if (sub.startsWith("0.2 PCT") || (!sub && zone === "X500")) {
    return (
      "Zone X (shaded) -- moderate risk. Inside the 0.2% annual-chance " +
      `(500-year) floodplain, outside the 1% (100-year) one. ${recommended}`
    );
  }
  if (sub.includes("LEVEE")) {
    return (
      "Zone X (shaded) -- reduced flood risk due to a levee. Flooding is still " +
      `possible if the levee is overtopped or fails. ${recommended}`
    );
  }
  if (sub.startsWith("1 PCT DEPTH")) {
    return (
      "Zone X (shaded) -- moderate risk. 1% annual-chance (100-year) flooding " +
      `with average depths under 1 foot. ${recommended}`
    );
  }
  if (sub.startsWith("1 PCT DRAINAGE")) {
    return (
      "Zone X (shaded) -- moderate risk. 1% annual-chance (100-year) flooding " +
      `from a drainage area under 1 square mile. ${recommended}`
    );
  }
  return (
    (sub
      ? `Zone X -- FEMA subtype "${sub}". `
      : "Zone X -- FEMA gives no subtype here, so moderate (shaded) and minimal " +
        "(unshaded) hazard cannot be told apart. ") +
    "Insurance not federally required. Check the FEMA flood map before treating this as low risk."
  );
}
