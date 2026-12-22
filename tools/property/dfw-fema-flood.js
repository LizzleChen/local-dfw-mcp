import { z } from "zod";
import { geocodeAddress, floodZoneAtPoint } from "../../lib/fema-flood.js";
import { ATTRIBUTION_TAG, withAttributionTag } from "../../lib/attribution.js";
import { errorResult, noMatchResult } from "../../lib/register.js";

/**
 * Adapted from local-austin-mcp's fema-flood.js tool (Apache-2.0). The handler
 * is unchanged (FEMA NFHL is national); only the example address is DFW. The
 * Zone X interpretation differs from upstream -- see lib/fema-flood.js.
 */
export const dfwFemaFlood = {
  name: "dfw_fema_flood",
  tier: "core",
  description: withAttributionTag(
    "Look up the FEMA flood zone for a DFW address. Returns the zone code (A, " +
      "AE, X, V, VE, etc.), Special Flood Hazard Area (SFHA) status, base flood " +
      "elevation, and a plain-English risk + insurance interpretation (Zone " +
      "A/AE/V require federal flood insurance). Long-term zone mapping only -- " +
      "for weather alerts happening now use dfw_nws_alerts; for the property's " +
      "value/owner use dfw_appraisal. Source: FEMA National Flood " +
      "Hazard Layer (NFHL). Geocodes via U.S. Census."
  ),
  inputSchema: {
    address: z.string().min(3).optional()
      .describe('Full address. Example: "1500 Marilla St Dallas TX 75201". Either address or lat+long required.'),
    latitude: z.number().min(-90).max(90).optional()
      .describe("Latitude (WGS-84). Use with longitude to skip geocoding — checks the flood zone at exactly this point."),
    longitude: z.number().min(-180).max(180).optional()
      .describe("Longitude (WGS-84, negative in Texas). Use with latitude to skip geocoding."),
  },
  async handler({ address, latitude, longitude }) {
    let lat = latitude;
    let lon = longitude;
    let geocoded = null;

    if (lat === undefined || lon === undefined) {
      if (!address) {
        return errorResult("dfw_fema_flood requires either an address or lat+long.", {
          reason: "missing_required_filter",
          recovery: 'Retry with address:"..." or with latitude + longitude.',
        });
      }
      geocoded = await geocodeAddress(address);
      if (!geocoded || geocoded.latitude === null) {
        return errorResult(`Could not geocode "${address}" via U.S. Census.`, {
          reason: "geocode_failed",
          query: { address },
          recovery: "Check the spelling and include city + state (ideally ZIP), or supply lat/long directly.",
        });
      }
      lat = geocoded.latitude;
      lon = geocoded.longitude;
    }

    const zone = await floodZoneAtPoint(lon, lat);
    if (!zone) {
      return noMatchResult(
        `No FEMA NFHL feature at (${lat.toFixed(6)}, ${lon.toFixed(6)}). This area may be unmapped or outside NFHL coverage.`,
        {
          query: { address, latitude: lat, longitude: lon },
          recovery:
            "Verify the coordinates; if they are right, report that FEMA has not mapped this point rather than guessing a zone.",
        }
      );
    }

    return {
      content: [
        { type: "text", text: formatResults(address, geocoded, lat, lon, zone) },
        { type: "text", text: JSON.stringify({ query: { address, latitude: lat, longitude: lon }, geocoded, zone }, null, 2) },
      ],
    };
  },
};

function formatResults(address, geocoded, lat, lon, zone) {
  const lines = [`# FEMA Flood Zone: ${address ?? `(${lat.toFixed(6)}, ${lon.toFixed(6)})`}`, ""];
  if (geocoded?.matched_address) {
    lines.push(`**Matched address (Census):** ${geocoded.matched_address}`, `**Lat/long:** ${lat.toFixed(6)}, ${lon.toFixed(6)}`, "");
  }
  lines.push(`## Zone ${zone.flood_zone}${zone.in_sfha ? " (in SFHA)" : ""}`);
  if (zone.zone_subtype) lines.push(`- **Subtype:** ${zone.zone_subtype}`);
  lines.push(`- **In Special Flood Hazard Area:** ${zone.in_sfha ? "YES" : "No"}`);
  if (zone.static_bfe !== null) lines.push(`- **Base Flood Elevation:** ${zone.static_bfe} ft`);
  if (zone.dfirm_id) lines.push(`- **FIRM panel:** ${zone.dfirm_id}`);
  lines.push("", "### Interpretation", zone.interpretation, "", "---", `Source: FEMA National Flood Hazard Layer (${zone.source_url})`, ATTRIBUTION_TAG);
  return lines.join("\n");
}
