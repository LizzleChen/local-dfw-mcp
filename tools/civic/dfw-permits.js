import { z } from "zod";
import { queryLayer, likeClause } from "../../lib/arcgis.js";
import { sodaQuery, sodaTextLike, encodeCursor, decodeCursor } from "../../lib/soda.js";
import { ARCGIS, SODA, requireVerified } from "../../lib/sources.js";
import { ATTRIBUTION_TAG, withAttributionTag } from "../../lib/attribution.js";
import { refusalResult } from "../../lib/register.js";

/**
 * dfw_permits -- new for local-dfw-mcp (v0.2 priority-4, Fort Worth-first per
 * the plan). City of Fort Worth's Development Permits ArcGIS layer is live
 * and current (verified 2026-07-14, newest File_Date same day) and was the
 * only source this tool queried until v0.3.
 *
 * Dallas (city="dallas", added 2026-12): Socrata e7gq-4sah was dead for
 * years but revived as a daily Accela-fed feed (verified 2026-12-19, newest
 * issued_date the prior day). Its issued_date is TEXT "MM/DD/YY", so ordering
 * and since_date filtering go through a substring-built "YYMMDD" key -- never
 * $order=issued_date (lexicographic, wrong across years). See lib/sources.js
 * SODA.dallas.permits for the full gotcha list.
 *
 * Fort Worth addresses are COMPONENTIZED upstream -- there is no single situs
 * string field (Full_Street_Address is usually null). Search is therefore
 * `street` (contains-match on Street_Name) + optional `addr_no` (exact match),
 * never a contains-match against one combined address string. The layer
 * also repeats a permit once per parcel it touches; those copies are merged
 * into one result (see fetchFortWorthGroups / mergePermitRows).
 *
 * v0.3 adds a McKinney branch (city="mckinney", ArcGIS "Energov Records"
 * layer on McKinney's on-prem server, live-verified 2026-07-15) WITH A
 * CAVEAT: that layer has NO DATE FIELD at all, so `address` is REQUIRED for
 * city="mckinney" (there is no newest-first browsing/listing there) and
 * results are ordered by ENT_NUMBER DESC, which only roughly groups recent
 * cases (not a true chronological sort) -- both facts are surfaced in the
 * output. `since_date` is accepted but ignored (with a note) for McKinney.
 *
 * v0.3 also adds an Arlington branch (city="arlington", ArcGIS "Issued
 * Permits" layer on Arlington's on-prem server, live-verified 2026-07-15).
 * Arlington's FOLDERNAME field IS a single string address (like McKinney,
 * unlike Fort Worth's componentized fields) -- `address` contains-matches it.
 * There is no single "permit number" field; a display ID is synthesized from
 * FOLDERTYPE+FOLDERYEAR+FOLDERSEQUENCE. A separate, smaller "Permit
 * Applications" layer exists upstream but is deliberately NOT wired (issued
 * permits only, matching the Fort Worth/McKinney contract) -- see
 * lib/sources.js `arlingtonPermitApplications` and resources/datasets-index.md.
 */
const ENTRY_LABEL = "dfw_permits";
const SOURCE_LABEL = "City of Fort Worth Open Data -- Development Permits";
const SOURCE_URL = ARCGIS.fortWorthPermits.url;

const MCK_ENTRY_LABEL = "dfw_permits (mckinney)";
const MCK_SOURCE_LABEL = "City of McKinney -- Energov Permits";
const MCK_SOURCE_URL = ARCGIS.mckinneyEnergov.url;

const ARL_ENTRY_LABEL = "dfw_permits (arlington)";
const ARL_SOURCE_LABEL = "City of Arlington -- Issued Permits";
const ARL_SOURCE_URL = ARCGIS.arlingtonPermits.url;

const DAL_ENTRY_LABEL = "dfw_permits (dallas)";
const DAL_SOURCE_LABEL = "City of Dallas Open Data -- Building Permits";
const DAL_SOURCE_URL = `${SODA.dallas.base}/d/${SODA.dallas.permits.id}`;
// Newest-Dallas-permit age beyond which the feed is called out as paused.
// Normal publication is daily (~200+ permits per weekday); 14 days tolerates
// holiday lulls. This feed was dead for years before reviving -- disclose a
// relapse rather than present month-old permits as "recent".
const DALLAS_PERMIT_LAG_DAYS = 14;

export const dfwPermits = {
  name: "dfw_permits",
  tier: "core",
  description: withAttributionTag(
    "Fort Worth (default), Dallas (city=\"dallas\"), McKinney " +
      "(city=\"mckinney\"), or Arlington (city=\"arlington\"). Search " +
      "building/development permits. Fort Worth addresses are componentized " +
      "upstream -- match on `street` (+ optional `addr_no`), not a one-line " +
      "address. Dallas, McKinney, and Arlington use `address` (single " +
      "string, contains-match). Dallas covers issued permits 2018-present, " +
      "updated daily; it publishes no status field and rarely a valuation. " +
      "McKinney's source has NO DATE FIELD, so `address` is REQUIRED for " +
      "city=\"mckinney\" and results are ordered by case number (not strictly " +
      "chronological). Arlington: issued permits only. Returns permit " +
      "number/ID, type, status, dates or filed-YYYY-MM (McKinney), address, " +
      "and owner/job value where published. Sources: City of Fort Worth / " +
      "McKinney / Arlington Open Data (ArcGIS), City of Dallas Open Data " +
      "(Socrata)."
  ),
  inputSchema: {
    city: z.enum(["fortworth", "mckinney", "arlington", "dallas"]).optional()
      .describe('Jurisdiction: "fortworth" (default), "dallas", "mckinney", or "arlington".'),
    street: z.string().min(2).optional()
      .describe('Fort Worth only. Street name only, contains-match against Street_Name (address is componentized -- do not include house number or suffix). Example: "Main", not "500 Main St".'),
    addr_no: z.number().int().positive().optional()
      .describe("Fort Worth only. House/building number (Addr_No), exact match. Combine with `street` to scope to one address."),
    address: z.string().min(3).optional()
      .describe('Dallas (optional), McKinney (REQUIRED for city="mckinney" -- the McKinney source has no date field, so browsing/newest-first listing is not possible there), or Arlington (optional). Contains-match against the permit address (Dallas: street_address; McKinney: ENT_MA1; Arlington: FOLDERNAME). Ignored for Fort Worth (use `street`/`addr_no` there).'),
    permit_type: z.string().min(2).optional()
      .describe('Free text, contains-match against Permit_Type / Permit_SubType / Permit_Category (Fort Worth), permit_type (Dallas), Work Class (McKinney), or FOLDERTYPE/WORKDESC (Arlington), e.g. "electrical", "roofing", "remodel".'),
    status: z.string().min(2).optional()
      .describe('Free text, contains-match against Current_Status (Fort Worth), ENT_STATUS (McKinney), or STATUSDESC (Arlington), e.g. "issued", "finaled", "in review". Ignored (with a note) for Dallas, whose feed lists issued permits only.'),
    since_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
      .describe("Fort Worth/Dallas/Arlington. ISO date (YYYY-MM-DD); only permits filed/issued on/after it (File_Date / issued_date / ISSUEDATE). Ignored (with a note) for city=\"mckinney\", which has no date field. Omit for the most recent permits regardless of date."),
    limit: z.number().int().min(1).max(100).default(25).describe("Max results (default 25)."),
    cursor: z.string().optional().describe("Opaque pagination cursor from a previous call."),
  },
  async handler({ city, street, addr_no, address, permit_type, status, since_date, limit, cursor }) {
    if (city === "mckinney") {
      return handleMcKinney({ address, permit_type, status, since_date, limit, cursor });
    }
    if (city === "arlington") {
      return handleArlington({ address, permit_type, status, since_date, limit, cursor });
    }
    if (city === "dallas") {
      return handleDallas({ street, address, permit_type, status, since_date, limit, cursor });
    }

    const entry = requireVerified(ARCGIS.fortWorthPermits, ENTRY_LABEL);

    const whereParts = [];
    if (street) whereParts.push(likeClause("Street_Name", street));
    if (typeof addr_no === "number") whereParts.push(`Addr_No = ${Math.trunc(addr_no)}`);
    if (permit_type) {
      whereParts.push(
        `(${likeClause("Permit_Type", permit_type)} OR ${likeClause("Permit_SubType", permit_type)} OR ${likeClause("Permit_Category", permit_type)})`
      );
    }
    if (status) whereParts.push(likeClause("Current_Status", status));
    if (since_date) whereParts.push(`File_Date >= TIMESTAMP '${since_date} 00:00:00'`);
    const where = whereParts.length ? whereParts.join(" AND ") : "1=1";

    const pageSize = limit ?? 25;
    const offset = decodeCursor(cursor)?.offset ?? 0;

    const { groups, nextOffset } = await fetchFortWorthGroups(entry.url, where, offset, pageSize);
    const page = groups.map(mergePermitRows);
    const nextCursor = nextOffset !== null ? encodeCursor(nextOffset) : null;

    const payload = {
      query: { street, addr_no, permit_type, status, since_date },
      count: page.length,
      results: page,
      nextCursor,
      offset,
    };

    return {
      content: [
        { type: "text", text: formatResults(payload, nextCursor) },
        { type: "text", text: JSON.stringify(payload, null, 2) },
      ],
    };
  },
};

// --- Fort Worth duplicate collapsing ---------------------------------------

// Upstream joins each permit to its parcels/owners, so a permit spanning N
// parcels is N rows (verified 2026-12-19: ~5% of rows; one umbrella permit had
// 39 copies, one per lot). Copies mostly differ in Owner_Full_Name and the
// parcel's address/Location_1 (PM26-11493 sits on both NW and NE 28th St),
// but some copies are stale snapshots: an older row still says "Pending" with
// no owner while its twin says "Issued" (PB26-14548) -- so the newest copy
// (latest Status_Date) supplies the record's fields.
//
// Copies are made adjacent by sorting Permit_No within the File_Date *day*:
// File_Date itself carries stray milliseconds on some copies (PE26-11975:
// ...000233 vs ...000000), which on a plain File_Date sort put them 58 rows
// apart. We page over raw rows and collapse each run; the cursor stays a
// raw-row offset but always lands on a permit boundary, so a permit never
// splits across pages.
const FW_OUT_FIELDS = [
  "Permit_No", "Permit_Type", "Permit_SubType", "Permit_Category",
  "B1_SPECIAL_TEXT", "B1_WORK_DESC", "Addr_No", "Direction", "Street_Name",
  "Street_Suffix", "Street_Suffix_Dir", "Full_Street_Address", "Zip_Code",
  "Owner_Full_Name", "File_Date", "Current_Status", "Status_Date",
  "Location_1", "JobValue", "Use_Type", "Specific_Use", "Units", "SqFt",
  "ObjectId",
];
const FW_ORDER = "CAST(File_Date AS DATE) DESC, Permit_No DESC, ObjectId ASC";
const FW_MAX_RECORDS = 1000; // layer maxRecordCount
const FW_MAX_FETCHES = 4;
const FW_MAX_OWNERS = 5;
const FW_MAX_ALSO_AT = 5; // text rendering only; JSON keeps the full list

/**
 * Fetch raw rows from `offset` and group adjacent copies of a permit until
 * pageSize complete permits are in hand. Returns the groups (arrays of raw
 * rows) and the raw offset the next page starts at (null when exhausted).
 */
export async function fetchFortWorthGroups(url, where, offset, pageSize) {
  // Over-fetch so one request normally covers the page despite copies.
  const chunk = Math.min(FW_MAX_RECORDS, pageSize * 2 + 10);
  const groups = []; // { start: raw offset, rows: [...] }
  let raw = offset;
  let exhausted = false;
  for (let i = 0; i < FW_MAX_FETCHES && groups.length <= pageSize && !exhausted; i++) {
    const rows = await queryLayer(url, {
      where,
      outFields: FW_OUT_FIELDS,
      resultRecordCount: chunk,
      resultOffset: raw,
      orderByFields: FW_ORDER,
      returnGeometry: false,
    });
    rows.forEach((r, j) => {
      const last = groups[groups.length - 1];
      if (last && r.Permit_No != null && last.rows[0].Permit_No === r.Permit_No) {
        last.rows.push(r);
      } else {
        groups.push({ start: raw + j, rows: [r] });
      }
    });
    raw += rows.length;
    if (rows.length < chunk) exhausted = true;
  }

  // A group is complete once the next permit has started (or rows ran out).
  if (groups.length > pageSize) {
    return { groups: groups.slice(0, pageSize).map((g) => g.rows), nextOffset: groups[pageSize].start };
  }
  if (exhausted) return { groups: groups.map((g) => g.rows), nextOffset: null };
  // Fetch cap hit (pathological copy counts): drop the possibly-unfinished
  // last group so it is re-read whole on the next page.
  const keep = Math.max(1, groups.length - 1);
  return {
    groups: groups.slice(0, keep).map((g) => g.rows),
    nextOffset: keep < groups.length ? groups[keep].start : raw,
  };
}

/** Collapse one permit's parcel rows into a single normalized record. */
export function mergePermitRows(rows) {
  if (rows.length === 1) return normalize(rows[0]);
  // Newest copy first: latest Status_Date, then highest ObjectId.
  const ordered = [...rows].sort((a, b) =>
    (b.Status_Date ?? 0) - (a.Status_Date ?? 0) || (b.ObjectId ?? 0) - (a.ObjectId ?? 0));
  const all = ordered.map(normalize);
  const r = { ...all[0] };

  const owners = [...new Set(all.map((x) => x.owner).filter(Boolean))];
  r.owner = owners.length
    ? owners.slice(0, FW_MAX_OWNERS).join("; ") +
      (owners.length > FW_MAX_OWNERS ? ` (+${owners.length - FW_MAX_OWNERS} more)` : "")
    : null;
  // Fill gaps (e.g. a copy with null Location_1) only from copies at the same
  // address, so lat/lng and zip never come from a different parcel.
  const sameAddr = all.filter((x) => x.address === r.address);
  for (const k of Object.keys(r)) {
    if (r[k] === null) r[k] = sameAddr.find((x) => x[k] !== null)?.[k] ?? null;
  }
  // Copies spell the same parcel inconsistently ("900 Heritage Trace" vs
  // "900 HERITAGE TRACE"), so compare addresses case/space-insensitively.
  const addrKey = (a) => a.toUpperCase().replace(/\s+/g, " ").trim();
  const seenAddr = new Set(r.address ? [addrKey(r.address)] : []);
  const others = [];
  for (const { address: a } of all) {
    if (a && !seenAddr.has(addrKey(a))) { seenAddr.add(addrKey(a)); others.push(a); }
  }
  if (others.length) r.other_addresses = others;
  return r;
}

// --- Dallas branch (2026-12, Socrata e7gq-4sah) ---------------------------

// issued_date is TEXT "MM/DD/YY". Rebuild a chronological "YYMMDD" key from
// substrings (all rows are 2018+, so a 2-digit year sorts correctly). Both
// forms below were verified live 2026-12-19 (the $where form's count matched
// the per-day totals exactly).
const DAL_YY = "substring(issued_date,7,2)";
const DAL_MM = "substring(issued_date,1,2)";
const DAL_DD = "substring(issued_date,4,2)";
const DAL_DATE_KEY = `${DAL_YY} || ${DAL_MM} || ${DAL_DD}`;
// permit_number is unique, so it makes the order total (stable offset paging).
const DAL_ORDER = `${DAL_YY} DESC, ${DAL_MM} DESC, ${DAL_DD} DESC, permit_number DESC`;
// The dataset starts 2018-01-01; an earlier since_date filters nothing.
const DAL_FIRST_YEAR = 2018;

/** "2026-12-15" -> "issued_date key >= '261215'"; null when it can't narrow. */
export function dallasSinceWhere(sinceDate) {
  const [y, m, d] = sinceDate.split("-");
  const year = Number(y);
  if (year < DAL_FIRST_YEAR) return null;
  // A 2-digit key can't express 2100+; nothing in the feed is that new.
  if (year > 2099) return "1=0";
  return `${DAL_DATE_KEY} >= '${y.slice(2)}${m}${d}'`;
}

/** "12/18/26" -> "2026-12-18"; anything else -> null. */
export function dallasIssuedToIso(v) {
  const m = typeof v === "string" ? v.match(/^(\d{2})\/(\d{2})\/(\d{2})$/) : null;
  return m ? `20${m[3]}-${m[1]}-${m[2]}` : null;
}

async function handleDallas({ street, address, permit_type, status, since_date, limit, cursor }) {
  const ds = requireVerified(SODA.dallas.permits, DAL_ENTRY_LABEL);

  const notes = [];
  // Fort Worth-style `street` is accepted as an address contains-match so a
  // caller reusing Fort Worth arguments still gets a sensible Dallas search.
  const addr = address ?? street;
  if (!address && street) {
    notes.push("`street` was used as an address contains-match -- Dallas addresses are a single string; prefer `address`.");
  }
  if (status) {
    notes.push("`status` is ignored for Dallas -- that feed lists issued permits only and publishes no status field.");
  }

  const whereParts = [];
  if (addr) whereParts.push(sodaTextLike(ds.addressField, addr));
  // permit_type only -- matching work_description too over-matches badly
  // (live: "demolition" hit plumbing permits saying "avoid demolition").
  if (permit_type) whereParts.push(sodaTextLike("permit_type", permit_type));
  if (since_date) {
    const w = dallasSinceWhere(since_date);
    if (w) whereParts.push(w);
  }

  const pageSize = limit ?? 25;
  const offset = decodeCursor(cursor)?.offset ?? 0;

  const rows = await sodaQuery(ds.id, {
    base: SODA.dallas.base,
    where: whereParts.length ? whereParts.join(" AND ") : undefined,
    order: DAL_ORDER,
    limit: pageSize + 1,
    offset,
  });

  const hasMore = rows.length > pageSize;
  const page = (hasMore ? rows.slice(0, pageSize) : rows).map(normalizeDallas);
  const nextCursor = hasMore ? encodeCursor(offset + pageSize) : null;

  // Unfiltered newest-first browse: the top row's age IS the feed's lag.
  const browsing = !addr && !permit_type && !since_date && offset === 0;
  if (browsing && page[0]?.issued_date) {
    const lagDays = Math.floor((Date.now() - Date.parse(page[0].issued_date)) / 86_400_000);
    if (lagDays > DALLAS_PERMIT_LAG_DAYS) {
      notes.push(
        `Dallas permit feed appears paused: its newest permit was issued ` +
          `${page[0].issued_date} (${lagDays} days ago), so permits issued since then are missing.`
      );
    }
  }

  const payload = {
    query: { city: "dallas", address: addr, permit_type, status, since_date },
    count: page.length,
    results: page,
    nextCursor,
    offset,
    notes,
  };

  return {
    content: [
      { type: "text", text: formatDallasResults(payload, nextCursor) },
      { type: "text", text: JSON.stringify(payload, null, 2) },
    ],
  };
}

function numOrNull(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function normalizeDallas(r) {
  // Some Accela-era rows carry a ", Dallas, TX" suffix; drop it for display.
  const address = orNull(r.street_address)?.replace(/,\s*Dallas,\s*TX\s*$/i, "") ?? null;
  return {
    permit_no: orNull(r.permit_number),
    permit_type: orNull(r.permit_type),
    issued_date: dallasIssuedToIso(r.issued_date),
    address,
    zip: orNull(r.zip_code),
    contractor: orNull(r.contractor),
    // Valuation is null on ~99.8% of Accela-era rows; never render a $0.
    value: numOrNull(r.value) || null,
    area_sqft: numOrNull(r.area) || null,
    land_use: orNull(r.land_use),
    work_description: orNull(r.work_description),
    source: DAL_SOURCE_LABEL,
    source_url: DAL_SOURCE_URL,
  };
}

function resultBlockDallas(r) {
  const lines = [`## ${r.permit_no ?? "(no permit #)"} -- ${r.permit_type ?? "Permit"}`];
  if (r.issued_date) lines.push(`- **Issued:** ${r.issued_date}`);
  if (r.address) lines.push(`- **Address:** ${r.address}${r.zip ? ` (${r.zip})` : ""}`);
  if (r.contractor) lines.push(`- **Contractor:** ${r.contractor}`);
  if (r.value !== null) lines.push(`- **Valuation:** $${r.value.toLocaleString("en-US")}`);
  if (r.area_sqft !== null) lines.push(`- **Area:** ${r.area_sqft.toLocaleString("en-US")} sq ft`);
  if (r.land_use) lines.push(`- **Land use:** ${r.land_use}`);
  // Upstream free text is third-party authored -- keep it visibly quoted.
  if (r.work_description) lines.push(`> ${truncated(r.work_description)}`);
  lines.push(`- **Source:** ${r.source} -- ${r.source_url}`);
  return lines.join("\n");
}

function formatDallasResults(p, nextCursor) {
  const q = p.query;
  const parts = [];
  if (q.address) parts.push(`address="${q.address}"`);
  if (q.permit_type) parts.push(`type=${q.permit_type}`);
  if (q.since_date) parts.push(`since ${q.since_date}`);

  const lines = [
    `# Dallas Permits: ${parts.join(", ") || "recent"} -- ${p.count} permit${p.count === 1 ? "" : "s"}`,
    "> Coverage: City of Dallas only -- issued permits, 2018-present, updated daily (newest first by issue date).",
    "",
  ];
  for (const n of p.notes ?? []) lines.push(`> ${n}`, "");

  if (p.count === 0) {
    lines.push("No permits matched. Try a broader `address` (e.g. street name only), or omit `since_date`.", "");
  }

  for (const r of p.results) {
    lines.push(resultBlockDallas(r), "");
  }

  if (nextCursor) {
    lines.push(`*More results available. Re-call with \`cursor: "${nextCursor}"\`.*`, "");
  }

  lines.push(
    "---",
    `Source: ${DAL_SOURCE_LABEL} (${DAL_SOURCE_URL})`,
    ATTRIBUTION_TAG
  );
  return lines.join("\n");
}

// --- McKinney branch (v0.3) -------------------------------------------

async function handleMcKinney({ address, permit_type, status, since_date, limit, cursor }) {
  if (!address) {
    return refusalResult(
      'dfw_permits (city="mckinney") requires `address` -- the McKinney ' +
        "Energov source publishes no date field, so newest-first " +
        "browsing/listing isn't possible there. Search by address instead " +
        '(contains-match, e.g. address:"216 W Virginia St").',
      {
        query: { city: "mckinney", address, permit_type, status, since_date },
        reason: "missing_required_filter",
        recovery:
          'Retry with address:"..." (contains-match). Date-based browsing is impossible for McKinney -- ' +
          "the upstream layer has no date field.",
      }
    );
  }

  const entry = requireVerified(ARCGIS.mckinneyEnergov, MCK_ENTRY_LABEL);

  const notes = [];
  if (since_date) {
    notes.push(
      `\`since_date\` is ignored for city="mckinney" -- that source has no ` +
        `date field to filter by. Results are ordered by case number ` +
        `(ENT_NUMBER DESC), which only roughly groups recent cases.`
    );
  }

  const whereParts = ["UPPER(MODULE) = 'PERMIT'"];
  whereParts.push(likeClause("ENT_MA1", address));
  if (permit_type) whereParts.push(likeClause("ENT_WORK_CLASS", permit_type));
  if (status) whereParts.push(likeClause("ENT_STATUS", status));
  const where = whereParts.join(" AND ");

  const pageSize = limit ?? 25;
  const offset = decodeCursor(cursor)?.offset ?? 0;

  const rows = await queryLayer(entry.url, {
    where,
    outFields: [
      "MODULE", "ENT_NUMBER", "ENT_WORK_CLASS", "ENT_DESCRIPTION",
      "ENT_STATUS", "ENT_PARCEL", "ENT_MA1", "ENT_MA2",
    ],
    resultRecordCount: pageSize + 1,
    resultOffset: offset,
    // No date field exists on this layer -- ENT_NUMBER DESC only roughly
    // groups recent cases (the year-month is embedded in the case number
    // prefix, e.g. "COM2026-07-00990"), it is NOT a true chronological sort.
    orderByFields: "ENT_NUMBER DESC",
    returnGeometry: false,
  });

  const hasMore = rows.length > pageSize;
  const page = (hasMore ? rows.slice(0, pageSize) : rows).map(normalizeMcKinney);
  const nextCursor = hasMore ? encodeCursor(offset + pageSize) : null;

  const payload = {
    query: { city: "mckinney", address, permit_type, status, since_date },
    count: page.length,
    results: page,
    nextCursor,
    offset,
    notes,
  };

  return {
    content: [
      { type: "text", text: formatMcKinneyResults(payload, nextCursor) },
      { type: "text", text: JSON.stringify(payload, null, 2) },
    ],
  };
}

// "COM2026-07-00990" -> "2026-07"; else null. This is the only "date" this
// source offers -- surfaced as "filed (from case number)", never implied to
// be an authoritative filing date.
function extractYearMonth(entNumber) {
  if (!entNumber) return null;
  const m = String(entNumber).match(/((?:19|20)\d{2})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}` : null;
}

function buildMcKinneyAddress(a) {
  const parts = [a.ENT_MA1, a.ENT_MA2]
    .filter((v) => v !== null && v !== undefined && String(v).trim() !== "");
  return parts.length ? parts.join(", ") : null;
}

function normalizeMcKinney(a) {
  return {
    permit_no: orNull(a.ENT_NUMBER),
    permit_type: orNull(a.ENT_WORK_CLASS),
    description: orNull(a.ENT_DESCRIPTION),
    status: orNull(a.ENT_STATUS),
    filed_from_case_number: extractYearMonth(a.ENT_NUMBER),
    address: buildMcKinneyAddress(a),
    parcel: orNull(a.ENT_PARCEL),
    source: MCK_SOURCE_LABEL,
    source_url: MCK_SOURCE_URL,
  };
}

function resultBlockMcKinney(r) {
  const title = [r.permit_no ?? "(no permit #)", "--", r.permit_type ?? "Permit"].join(" ");
  const lines = [`## ${title}`];
  const meta = [];
  if (r.status) meta.push(`**Status:** ${r.status}`);
  if (r.filed_from_case_number) meta.push(`**Filed (from case number):** ${r.filed_from_case_number}`);
  if (meta.length) lines.push(`- ${meta.join("  |  ")}`);
  if (r.address) lines.push(`- **Address:** ${r.address}`);
  if (r.parcel) lines.push(`- **Parcel:** ${r.parcel}`);
  // Upstream free text is third-party authored -- keep it visibly quoted.
  if (r.description) lines.push(`> ${truncated(r.description)}`);
  lines.push(`- **Source:** ${r.source} -- ${r.source_url}`);
  return lines.join("\n");
}

function formatMcKinneyResults(p, nextCursor) {
  const q = p.query;
  const parts = [];
  if (q.address) parts.push(`address="${q.address}"`);
  if (q.permit_type) parts.push(`type=${q.permit_type}`);
  if (q.status) parts.push(`status=${q.status}`);

  const lines = [
    `# McKinney Permits: ${parts.join(", ") || "recent"} -- ${p.count} permit${p.count === 1 ? "" : "s"}`,
    "> Coverage: City of McKinney only (permits, MODULE='PERMIT' rows only -- plans excluded).",
    "> Caveat: results are NOT date-sorted -- the McKinney source publishes no date field. " +
      "Ordered by case number (roughly newest-first, not strictly chronological).",
    "",
  ];
  for (const n of p.notes ?? []) lines.push(`> ${n}`, "");

  if (p.count === 0) {
    lines.push("No permits matched. Try a broader `address`.", "");
  }

  for (const r of p.results) {
    lines.push(resultBlockMcKinney(r), "");
  }

  if (nextCursor) {
    lines.push(`*More results available. Re-call with \`cursor: "${nextCursor}"\`.*`, "");
  }

  lines.push(
    "---",
    `Source: ${MCK_SOURCE_LABEL} (${MCK_SOURCE_URL})`,
    ATTRIBUTION_TAG
  );
  return lines.join("\n");
}

// --- Arlington branch (v0.3) -------------------------------------------

async function handleArlington({ address, permit_type, status, since_date, limit, cursor }) {
  const entry = requireVerified(ARCGIS.arlingtonPermits, ARL_ENTRY_LABEL);

  const whereParts = [];
  if (address) whereParts.push(likeClause("FOLDERNAME", address));
  if (permit_type) {
    whereParts.push(
      `(${likeClause("FOLDERTYPE", permit_type)} OR ${likeClause("WORKDESC", permit_type)} OR ${likeClause("SUBDESC", permit_type)})`
    );
  }
  if (status) whereParts.push(likeClause("STATUSDESC", status));
  if (since_date) whereParts.push(`ISSUEDATE >= TIMESTAMP '${since_date} 00:00:00'`);
  const where = whereParts.length ? whereParts.join(" AND ") : "1=1";

  const pageSize = limit ?? 25;
  const offset = decodeCursor(cursor)?.offset ?? 0;

  const rows = await queryLayer(entry.url, {
    where,
    outFields: [
      "FOLDERTYPE", "FOLDERYEAR", "FOLDERSEQUENCE", "STATUSDESC", "ISSUEDATE",
      "FINALDATE", "SUBDESC", "WORKDESC", "FOLDERNAME",
      "ConstructionValuationDeclared", "MainUse",
    ],
    resultRecordCount: pageSize + 1,
    resultOffset: offset,
    orderByFields: "ISSUEDATE DESC",
    returnGeometry: false,
  });

  const hasMore = rows.length > pageSize;
  const page = (hasMore ? rows.slice(0, pageSize) : rows).map(normalizeArlington);
  const nextCursor = hasMore ? encodeCursor(offset + pageSize) : null;

  const payload = {
    query: { city: "arlington", address, permit_type, status, since_date },
    count: page.length,
    results: page,
    nextCursor,
    offset,
  };

  return {
    content: [
      { type: "text", text: formatArlingtonResults(payload, nextCursor) },
      { type: "text", text: JSON.stringify(payload, null, 2) },
    ],
  };
}

// No single "permit number" field is published -- synthesize a readable
// display ID from FOLDERTYPE+FOLDERYEAR+FOLDERSEQUENCE (e.g. "CP22-062954").
// Never presented as an official permit number, just a stable display ID.
function buildArlingtonPermitId(a) {
  const parts = [a.FOLDERTYPE, a.FOLDERYEAR].filter((v) => v !== null && v !== undefined && v !== "");
  const prefix = parts.join("");
  return a.FOLDERSEQUENCE ? `${prefix}-${a.FOLDERSEQUENCE}` : orNull(prefix || null);
}

function normalizeArlington(a) {
  return {
    permit_id: buildArlingtonPermitId(a),
    permit_type: orNull(a.FOLDERTYPE),
    work_description: orNull(a.WORKDESC),
    sub_description: orNull(a.SUBDESC),
    status: orNull(a.STATUSDESC),
    issue_date: epochToDate(a.ISSUEDATE),
    final_date: epochToDate(a.FINALDATE),
    address: orNull(a.FOLDERNAME),
    valuation: parseJobValue(a.ConstructionValuationDeclared),
    main_use: orNull(a.MainUse),
    source: ARL_SOURCE_LABEL,
    source_url: ARL_SOURCE_URL,
  };
}

function resultBlockArlington(r) {
  const title = [r.permit_id ?? "(no permit id)", "--", r.permit_type ?? "Permit"].join(" ");
  const lines = [`## ${title}`];
  const meta = [];
  if (r.status) meta.push(`**Status:** ${r.status}`);
  if (r.issue_date) meta.push(`**Issued:** ${r.issue_date}`);
  if (r.final_date) meta.push(`**Final:** ${r.final_date}`);
  if (meta.length) lines.push(`- ${meta.join("  |  ")}`);
  if (r.address) lines.push(`- **Address:** ${r.address}`);
  if (r.valuation !== null) lines.push(`- **Valuation:** $${r.valuation.toLocaleString("en-US")}`);
  if (r.main_use) lines.push(`- **Main use:** ${r.main_use}`);
  if (r.sub_description) lines.push(`- **Sub type:** ${r.sub_description}`);
  if (r.work_description) lines.push(`> ${truncated(r.work_description)}`);
  lines.push(`- **Source:** ${r.source} -- ${r.source_url}`);
  return lines.join("\n");
}

function formatArlingtonResults(p, nextCursor) {
  const q = p.query;
  const parts = [];
  if (q.address) parts.push(`address="${q.address}"`);
  if (q.permit_type) parts.push(`type=${q.permit_type}`);
  if (q.status) parts.push(`status=${q.status}`);
  if (q.since_date) parts.push(`since ${q.since_date}`);

  const lines = [
    `# Arlington Permits: ${parts.join(", ") || "recent"} -- ${p.count} permit${p.count === 1 ? "" : "s"}`,
    "> Coverage: City of Arlington only (issued permits; a separate Permit Applications layer exists but is not wired).",
    "",
  ];

  if (p.count === 0) {
    lines.push("No permits matched. Try a broader `address`, or omit `since_date`.", "");
  }

  for (const r of p.results) {
    lines.push(resultBlockArlington(r), "");
  }

  if (nextCursor) {
    lines.push(`*More results available. Re-call with \`cursor: "${nextCursor}"\`.*`, "");
  }

  lines.push(
    "---",
    `Source: ${ARL_SOURCE_LABEL} (${ARL_SOURCE_URL})`,
    ATTRIBUTION_TAG
  );
  return lines.join("\n");
}

// --- helpers ---------------------------------------------------------------

function orNull(v) {
  return v === undefined || v === null || v === "" ? null : v;
}

function orNullNA(v) {
  const n = orNull(v);
  return n === "NA" ? null : n;
}

function epochToDate(v) {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? new Date(n).toISOString().slice(0, 10) : null;
}

// B1_WORK_DESC carries a real free-text description on older permits but is
// literally the placeholder string "B1_WORK_DESC" on most modern rows (an
// upstream field-mapping bug) -- filter that placeholder out rather than
// surfacing it as if it were a description.
function cleanWorkDesc(v) {
  const n = orNull(v);
  return n === "B1_WORK_DESC" ? null : n;
}

function parseLatLng(loc) {
  if (!loc || typeof loc !== "string") return null;
  const m = loc.match(/(-?\d+\.?\d*)\s*,\s*(-?\d+\.?\d*)/);
  if (!m) return null;
  return { lat: Number(m[1]), lng: Number(m[2]) };
}

function parseJobValue(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// Componentized address -> a display string, for humans only (never used for
// matching -- Fort Worth publishes no single situs field to match against).
function buildAddress(a) {
  // Components can carry stray whitespace ("WILDCAT WAY N ").
  const parts = [a.Addr_No, a.Direction, a.Street_Name, a.Street_Suffix, a.Street_Suffix_Dir]
    .map((v) => (v === null || v === undefined ? "" : String(v).trim()))
    .filter((v) => v !== "");
  if (parts.length) return parts.join(" ");
  return orNull(a.Full_Street_Address);
}

function normalize(a) {
  const loc = parseLatLng(a.Location_1);
  return {
    permit_no: orNull(a.Permit_No),
    permit_type: orNull(a.Permit_Type),
    permit_subtype: orNull(a.Permit_SubType),
    permit_category: orNullNA(a.Permit_Category),
    status: orNull(a.Current_Status),
    file_date: epochToDate(a.File_Date),
    status_date: epochToDate(a.Status_Date),
    address: buildAddress(a),
    addr_no: a.Addr_No ?? null,
    street_name: orNull(a.Street_Name),
    street_suffix: orNull(a.Street_Suffix),
    zip: a.Zip_Code ?? null,
    owner: orNull(a.Owner_Full_Name),
    job_value: parseJobValue(a.JobValue),
    use_type: orNull(a.Use_Type),
    specific_use: orNull(a.Specific_Use),
    units: orNull(a.Units),
    sqft: orNull(a.SqFt),
    special_text: orNull(a.B1_SPECIAL_TEXT),
    work_description: cleanWorkDesc(a.B1_WORK_DESC),
    lat: loc?.lat ?? null,
    lng: loc?.lng ?? null,
    source: SOURCE_LABEL,
    source_url: SOURCE_URL,
  };
}

function truncated(text, max = 300) {
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function resultBlock(r) {
  const title = [r.permit_no ?? "(no permit #)", "--", r.permit_type ?? "Permit"].join(" ");
  const lines = [`## ${title}${r.permit_subtype ? ` (${r.permit_subtype})` : ""}`];
  const meta = [];
  if (r.status) meta.push(`**Status:** ${r.status}`);
  if (r.file_date) meta.push(`**Filed:** ${r.file_date}`);
  if (r.status_date) meta.push(`**Status date:** ${r.status_date}`);
  if (meta.length) lines.push(`- ${meta.join("  |  ")}`);
  if (r.address) lines.push(`- **Address:** ${r.address}${r.zip ? ` (${r.zip})` : ""}`);
  if (r.other_addresses) {
    const shown = r.other_addresses.slice(0, FW_MAX_ALSO_AT).join("; ");
    const more = r.other_addresses.length - FW_MAX_ALSO_AT;
    lines.push(`- **Also at:** ${shown}${more > 0 ? ` (+${more} more)` : ""}`);
  }
  if (r.owner) lines.push(`- **Owner:** ${r.owner}`);
  if (r.job_value !== null) lines.push(`- **Job value:** $${r.job_value.toLocaleString("en-US")}`);
  if (r.use_type) lines.push(`- **Use:** ${r.use_type}${r.specific_use ? ` / ${r.specific_use}` : ""}`);
  // Upstream free text is third-party authored -- keep it visibly quoted, not
  // rendered as bare prose (prompt-injection hygiene).
  if (r.special_text) lines.push(`> ${truncated(r.special_text)}`);
  if (r.work_description) lines.push(`> ${truncated(r.work_description)}`);
  lines.push(`- **Source:** ${r.source} -- ${r.source_url}`);
  return lines.join("\n");
}

function formatResults(p, nextCursor) {
  const q = p.query;
  const parts = [];
  if (q.street) parts.push(`street="${q.street}"`);
  if (q.addr_no) parts.push(`addr_no=${q.addr_no}`);
  if (q.permit_type) parts.push(`type=${q.permit_type}`);
  if (q.status) parts.push(`status=${q.status}`);
  if (q.since_date) parts.push(`since ${q.since_date}`);

  const lines = [
    `# Fort Worth Permits: ${parts.join(", ") || "recent"} -- ${p.count} permit${p.count === 1 ? "" : "s"}`,
    '> Coverage: Fort Worth only (default city). Dallas, McKinney, and Arlington are available via `city`.',
    "",
  ];

  if (p.count === 0) {
    lines.push(
      "No permits matched. Try a broader `street` name, drop `addr_no`, or omit `since_date`.",
      ""
    );
  }

  for (const r of p.results) {
    lines.push(resultBlock(r), "");
  }

  if (nextCursor) {
    lines.push(`*More results available. Re-call with \`cursor: "${nextCursor}"\`.*`, "");
  }

  lines.push(
    "---",
    `Source: ${SOURCE_LABEL} (${SOURCE_URL})`,
    ATTRIBUTION_TAG
  );
  return lines.join("\n");
}
