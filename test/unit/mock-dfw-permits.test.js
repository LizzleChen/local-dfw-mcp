/**
 * Offline handler test for dfw_permits using undici's MockAgent (no live network).
 */
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { MockAgent, setGlobalDispatcher, getGlobalDispatcher } from "undici";
import { dfwPermits } from "../../tools/civic/dfw-permits.js";
import { ARCGIS, SODA } from "../../lib/sources.js";

let mockAgent;
let prevDispatcher;

before(() => {
  process.env.DFW_CACHE_DISABLED = "1";
  prevDispatcher = getGlobalDispatcher();
});

beforeEach(() => {
  mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
});

after(async () => {
  await mockAgent.close();
  setGlobalDispatcher(prevDispatcher);
  delete process.env.DFW_CACHE_DISABLED;
});

const PERMIT_ATTRS = {
  Permit_No: "PB26-10179",
  Permit_Type: "Residential Building Permit",
  Permit_SubType: "New Construction",
  Permit_Category: "NA",
  B1_SPECIAL_TEXT: null,
  B1_WORK_DESC: "B1_WORK_DESC",
  Addr_No: 500,
  Direction: null,
  Street_Name: "MAIN",
  Street_Suffix: "ST",
  Street_Suffix_Dir: null,
  Full_Street_Address: null,
  Zip_Code: 76102,
  Owner_Full_Name: "ASTUTE REALTY LLC",
  File_Date: 1783987200000,
  Current_Status: "Issued",
  Status_Date: 1783987200000,
  Location_1: "(32.7555, -97.3308)",
  JobValue: "220000.0",
  Use_Type: "Single Family Residence",
  Specific_Use: null,
  Units: "1",
  SqFt: "2400",
};

function mockPermitsQuery(attrsList, status = 200) {
  mockAgent
    .get("https://services5.arcgis.com")
    .intercept({ path: (p) => p.includes("/CFW_Open_Data_Development_Permits_View/FeatureServer/0/query"), method: "GET" })
    .reply(
      status,
      status === 200 ? { features: attrsList.map((attributes) => ({ attributes })) } : "server error",
      { headers: { "content-type": "application/json" } }
    )
    .persist();
}

test("dfw_permits: normalizes Fort Worth permit records, builds componentized address, cleans placeholder work_desc", async () => {
  mockPermitsQuery([PERMIT_ATTRS]);
  const res = await dfwPermits.handler({ street: "Main", limit: 5 });
  const payload = JSON.parse(res.content[1].text);
  assert.equal(payload.count, 1);
  const r = payload.results[0];
  assert.equal(r.permit_no, "PB26-10179");
  assert.equal(r.address, "500 MAIN ST");
  assert.equal(r.permit_category, null); // "NA" -> null
  assert.equal(r.work_description, null); // placeholder filtered out
  assert.equal(r.job_value, 220000);
  assert.equal(r.lat, 32.7555);
  assert.equal(r.lng, -97.3308);
  assert.match(res.content[0].text, /Fort Worth only/);
});

test("dfw_permits: real work description passes through, rendered as quoted block", async () => {
  mockPermitsQuery([{ ...PERMIT_ATTRS, B1_WORK_DESC: "Demolish detached garage" }]);
  const res = await dfwPermits.handler({ street: "Main", limit: 5 });
  const payload = JSON.parse(res.content[1].text);
  assert.equal(payload.results[0].work_description, "Demolish detached garage");
  assert.match(res.content[0].text, /> Demolish detached garage/);
});

// --- Dallas branch (Socrata e7gq-4sah) ---------------------------------

const DALLAS_ROW = {
  permit_number: "RES-ROOF-26-000910",
  permit_type: "Residential Roofing Permit",
  issued_date: "12/01/26",
  work_description: "REMOVE OLD ROOFING SYSTEM DOWN TO THE DECK AND REPLACE",
  street_address: "4516 RIDGESIDE DR, Dallas, TX",
  zip_code: "75244",
};

// Captures each request's decoded query string so tests can assert on the
// SoQL that was sent.
function mockDallasPermits(records, seen = []) {
  mockAgent
    .get("https://www.dallasopendata.com")
    .intercept({
      path: (p) => {
        if (!p.startsWith("/resource/e7gq-4sah.json")) return false;
        seen.push(decodeURIComponent(p.replace(/\+/g, " ")));
        return true;
      },
      method: "GET",
    })
    .reply(200, records, { headers: { "content-type": "application/json" } })
    .persist();
  return seen;
}

test("dfw_permits: city=dallas normalizes the text MM/DD/YY date and strips the ', Dallas, TX' suffix", async () => {
  const seen = mockDallasPermits([DALLAS_ROW]);
  const res = await dfwPermits.handler({ city: "dallas", address: "Ridgeside", limit: 5 });
  const payload = JSON.parse(res.content[1].text);
  const r = payload.results[0];
  assert.equal(r.permit_no, "RES-ROOF-26-000910");
  assert.equal(r.issued_date, "2026-12-01");
  assert.equal(r.address, "4516 RIDGESIDE DR");
  assert.equal(r.zip, "75244");
  assert.equal(r.value, null); // no valuation published -> null, never $0
  assert.match(res.content[0].text, /# Dallas Permits/);
  assert.match(res.content[0].text, /City of Dallas only/);
  assert.doesNotMatch(res.content[0].text, /Valuation/);
  // Address is a contains-match on street_address; order is the YYMMDD
  // substring key, never the lexicographic text column.
  assert.match(seen[0], /upper\(street_address\) like '%RIDGESIDE%'/);
  assert.match(seen[0], /\$order=substring\(issued_date,7,2\) DESC/);
  assert.doesNotMatch(seen[0], /\$order=issued_date/);
});

test("dfw_permits: city=dallas since_date filters on the substring-built YYMMDD key", async () => {
  const seen = mockDallasPermits([DALLAS_ROW]);
  await dfwPermits.handler({ city: "dallas", since_date: "2026-12-15" });
  assert.match(seen[0], /substring\(issued_date,7,2\) \|\| substring\(issued_date,1,2\) \|\| substring\(issued_date,4,2\) >= '261215'/);
});

test("dfw_permits: city=dallas since_date before the feed starts adds no filter", async () => {
  const seen = mockDallasPermits([DALLAS_ROW]);
  await dfwPermits.handler({ city: "dallas", since_date: "2015-06-01" });
  assert.doesNotMatch(seen[0], /\$where=/);
});

test("dfw_permits: city=dallas notes that status is ignored and maps street to address", async () => {
  const seen = mockDallasPermits([DALLAS_ROW]);
  const res = await dfwPermits.handler({ city: "dallas", street: "Ridgeside", status: "issued" });
  const payload = JSON.parse(res.content[1].text);
  assert.ok(payload.notes.some((n) => /status/.test(n) && /ignored/.test(n)));
  assert.ok(payload.notes.some((n) => /`street` was used/.test(n)));
  assert.match(seen[0], /upper\(street_address\) like '%RIDGESIDE%'/);
});

test("dfw_permits: city=dallas browsing notes a paused feed when the newest permit is stale", async () => {
  const old = new Date(Date.now() - 30 * 86_400_000);
  const mmddyy = `${String(old.getUTCMonth() + 1).padStart(2, "0")}/${String(old.getUTCDate()).padStart(2, "0")}/${String(old.getUTCFullYear()).slice(2)}`;
  mockDallasPermits([{ ...DALLAS_ROW, issued_date: mmddyy }]);
  const res = await dfwPermits.handler({ city: "dallas" });
  const payload = JSON.parse(res.content[1].text);
  assert.ok(payload.notes.some((n) => /appears paused/.test(n)));
});

test("dfw_permits: city=dallas has no paused note for a fresh feed", async () => {
  const now = new Date();
  const mmddyy = `${String(now.getUTCMonth() + 1).padStart(2, "0")}/${String(now.getUTCDate()).padStart(2, "0")}/${String(now.getUTCFullYear()).slice(2)}`;
  mockDallasPermits([{ ...DALLAS_ROW, issued_date: mmddyy }]);
  const payload = JSON.parse((await dfwPermits.handler({ city: "dallas" })).content[1].text);
  assert.ok(!payload.notes.some((n) => /paused/.test(n)));
});

test("dfw_permits: city=dallas paginates with a cursor when more rows exist", async () => {
  mockDallasPermits([DALLAS_ROW, { ...DALLAS_ROW, permit_number: "B" }, { ...DALLAS_ROW, permit_number: "C" }]);
  const payload = JSON.parse((await dfwPermits.handler({ city: "dallas", limit: 2 })).content[1].text);
  assert.equal(payload.count, 2);
  assert.ok(payload.nextCursor);
});

test("dfw_permits: flipping SODA.dallas.permits to verified:false throws a clear error", async () => {
  SODA.dallas.permits.verified = false;
  try {
    await assert.rejects(() => dfwPermits.handler({ city: "dallas" }), /not verified/);
  } finally {
    SODA.dallas.permits.verified = true;
  }
});

test("dfw_permits: flipping fortWorthPermits to verified:false throws a clear error", async () => {
  ARCGIS.fortWorthPermits.verified = false;
  try {
    await assert.rejects(() => dfwPermits.handler({ street: "Main" }), /not verified/);
  } finally {
    ARCGIS.fortWorthPermits.verified = true;
  }
});

// --- McKinney branch (v0.3) -------------------------------------------

const MCKINNEY_PERMIT_ATTRS = {
  MODULE: "PERMIT",
  ENT_NUMBER: "SIGN2023-08-00454",
  ENT_WORK_CLASS: "Wall Sign",
  ENT_DESCRIPTION: "WALL SIGN - LOYO BURGER (Sign 1)",
  ENT_STATUS: "Complete",
  ENT_PARCEL: "R-10486-00A-0010-1",
  ENT_MA1: "216 W VIRGINIA ST 102",
  ENT_MA2: "MCKINNEY, TX 75069",
};

function mockMcKinneyPermits(attrsList, status = 200) {
  mockAgent
    .get("https://maps.mckinneytexas.org")
    .intercept({ path: (p) => p.includes("/EnergovRecords/MapServer/0/query"), method: "GET" })
    .reply(
      status,
      status === 200 ? { features: attrsList.map((attributes) => ({ attributes })) } : "server error",
      { headers: { "content-type": "application/json" } }
    )
    .persist();
}

test('dfw_permits: city="mckinney" requires address, no network call', async () => {
  const res = await dfwPermits.handler({ city: "mckinney" });
  assert.equal(res.structuredContent.not_covered, true);
  assert.match(res.structuredContent.message, /requires `address`/);
  assert.match(res.structuredContent.message, /no date field/);
});

test('dfw_permits: city="mckinney" queries the McKinney Energov layer, filters to MODULE=PERMIT, parses filed YYYY-MM', async () => {
  mockMcKinneyPermits([MCKINNEY_PERMIT_ATTRS]);
  const res = await dfwPermits.handler({ city: "mckinney", address: "216 W Virginia St", limit: 5 });
  const payload = JSON.parse(res.content[1].text);
  assert.equal(payload.count, 1);
  const r = payload.results[0];
  assert.equal(r.permit_no, "SIGN2023-08-00454");
  assert.equal(r.permit_type, "Wall Sign");
  assert.equal(r.filed_from_case_number, "2023-08");
  assert.equal(r.address, "216 W VIRGINIA ST 102, MCKINNEY, TX 75069");
  assert.match(res.content[0].text, /McKinney Permits/);
  assert.match(res.content[0].text, /NOT date-sorted/);
});

test('dfw_permits: city="mckinney" where clause always filters MODULE=PERMIT (PLAN rows excluded at the query layer)', async () => {
  let capturedWhere = null;
  mockAgent
    .get("https://maps.mckinneytexas.org")
    .intercept({
      path: (p) => {
        if (!p.includes("/EnergovRecords/MapServer/0/query")) return false;
        capturedWhere = new URL(`https://maps.mckinneytexas.org${p}`).searchParams.get("where") ?? "";
        return true;
      },
      method: "GET",
    })
    .reply(200, { features: [] }, { headers: { "content-type": "application/json" } })
    .persist();

  await dfwPermits.handler({ city: "mckinney", address: "Virginia", limit: 5 });
  assert.match(capturedWhere, /UPPER\(MODULE\) = 'PERMIT'/);
});

// --- Arlington branch (v0.3) --------------------------------------------

const ARLINGTON_PERMIT_ATTRS = {
  FOLDERTYPE: "CP",
  FOLDERYEAR: "25",
  FOLDERSEQUENCE: "006792",
  STATUSDESC: "Issued",
  ISSUEDATE: 1784045563570,
  FINALDATE: null,
  SUBDESC: "Utility & Miscellaneous",
  WORKDESC: "New Construction",
  FOLDERNAME: "4501 W PLEASANT RIDGE ROAD",
  ConstructionValuationDeclared: 175000.0,
  MainUse: "Indoor/Outdoor Sport Complex",
};

function mockArlingtonPermits(attrsList, status = 200) {
  mockAgent
    .get("https://gis2.arlingtontx.gov")
    .intercept({ path: (p) => p.includes("/OD_Property/MapServer/1/query"), method: "GET" })
    .reply(
      status,
      status === 200 ? { features: attrsList.map((attributes) => ({ attributes })) } : "server error",
      { headers: { "content-type": "application/json" } }
    )
    .persist();
}

test('dfw_permits: city="arlington" queries the Arlington Issued Permits layer and normalizes fields', async () => {
  mockArlingtonPermits([ARLINGTON_PERMIT_ATTRS]);
  const res = await dfwPermits.handler({ city: "arlington", address: "4501 W Pleasant Ridge", limit: 5 });
  const payload = JSON.parse(res.content[1].text);
  assert.equal(payload.count, 1);
  const r = payload.results[0];
  assert.equal(r.permit_id, "CP25-006792");
  assert.equal(r.status, "Issued");
  assert.equal(r.address, "4501 W PLEASANT RIDGE ROAD");
  assert.equal(r.valuation, 175000);
  assert.equal(r.issue_date, "2026-07-14"); // epoch -> date
  assert.match(res.content[0].text, /Arlington Permits/);
});

test("dfw_permits: city=arlington with no filters queries all recent issued permits, no address required", async () => {
  mockArlingtonPermits([ARLINGTON_PERMIT_ATTRS]);
  const res = await dfwPermits.handler({ city: "arlington", limit: 5 });
  const payload = JSON.parse(res.content[1].text);
  assert.equal(payload.count, 1);
  assert.match(res.content[0].text, /issued permits/);
});
