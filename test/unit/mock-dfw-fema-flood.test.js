/**
 * Offline handler tests for dfw_fema_flood using undici's MockAgent. The
 * subtypes are the ones FEMA publishes for Zone X in the four core counties
 * (live-verified 2026-12-22), plus "1 PCT FUTURE CONDITIONS" from elsewhere
 * in Texas as the unrecognized case.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { MockAgent, setGlobalDispatcher, getGlobalDispatcher } from "undici";
import { dfwFemaFlood } from "../../tools/property/dfw-fema-flood.js";

let mockAgent;
let prevDispatcher;
let nextLatitude = 32.1;

before(() => {
  prevDispatcher = getGlobalDispatcher();
  mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
});

after(async () => {
  await mockAgent.close();
  setGlobalDispatcher(prevDispatcher);
});

async function lookup(attributes) {
  mockAgent
    .get("https://hazards.fema.gov")
    .intercept({ path: (p) => p.includes("/NFHL/MapServer/28/query"), method: "GET" })
    .reply(
      200,
      { features: [{ attributes: { STATIC_BFE: -9999, DEPTH: -9999, DFIRM_ID: "48113C", ...attributes } }] },
      { headers: { "content-type": "application/json" } }
    );
  // A fresh point each time, so the 24h flood cache never answers.
  nextLatitude += 0.01;
  const res = await dfwFemaFlood.handler({ latitude: nextLatitude, longitude: -96.786188 });
  return { text: res.content[0].text, zone: JSON.parse(res.content[1].text).zone };
}

const zoneX = (ZONE_SUBTY, SFHA_TF = "F") => lookup({ FLD_ZONE: "X", ZONE_SUBTY, SFHA_TF });

for (const subtype of [
  "0.2 PCT ANNUAL CHANCE FLOOD HAZARD",
  "0.2 PCT ANNUAL CHANCE FLOOD HAZARD CONTAINED IN STRUCTURE",
]) {
  test(`dfw_fema_flood: Zone X "${subtype}" is inside the 0.2% floodplain`, async () => {
    const { text, zone } = await zoneX(subtype);
    assert.equal(zone.in_sfha, false);
    assert.match(zone.interpretation, /shaded.*Inside the 0\.2% annual-chance/);
    assert.doesNotMatch(text, /minimal|Outside the 1% and 0\.2%/);
  });
}

test("dfw_fema_flood: a null SFHA flag does not change the 0.2% reading", async () => {
  const { zone } = await zoneX("0.2 PCT ANNUAL CHANCE FLOOD HAZARD", null);
  assert.match(zone.interpretation, /Inside the 0\.2% annual-chance/);
});

test("dfw_fema_flood: Zone X minimal hazard is outside both floodplains", async () => {
  const { zone } = await zoneX("AREA OF MINIMAL FLOOD HAZARD");
  assert.match(zone.interpretation, /minimal flood hazard\. Outside the 1% and 0\.2%/);
});

for (const [subtype, expected] of [
  ["AREA WITH REDUCED FLOOD RISK DUE TO LEVEE", /levee is overtopped or fails/],
  ["1 PCT DEPTH LESS THAN 1 FOOT", /depths under 1 foot/],
  ["1 PCT DRAINAGE AREA LESS THAN 1 SQUARE MILE", /drainage area under 1 square mile/],
  ["1 PCT FUTURE CONDITIONS", /FEMA subtype "1 PCT FUTURE CONDITIONS"/],
  [null, /no subtype here/],
]) {
  test(`dfw_fema_flood: Zone X subtype ${subtype} is not called minimal hazard`, async () => {
    const { zone } = await zoneX(subtype);
    assert.match(zone.interpretation, expected);
    assert.doesNotMatch(zone.interpretation, /minimal flood hazard|Outside the 1% and 0\.2%/);
  });
}

test("dfw_fema_flood: Zone AE still requires insurance", async () => {
  const { zone } = await lookup({ FLD_ZONE: "AE", ZONE_SUBTY: "FLOODWAY", SFHA_TF: "T" });
  assert.equal(zone.in_sfha, true);
  assert.match(zone.interpretation, /HIGH RISK.*REQUIRE flood insurance/);
});

test("dfw_fema_flood: a blank SFHA flag on Zone AE still reads as in the SFHA", async () => {
  const { text, zone } = await lookup({ FLD_ZONE: "AE", ZONE_SUBTY: null, SFHA_TF: null });
  assert.equal(zone.in_sfha, true);
  assert.match(text, /In Special Flood Hazard Area:\*\* YES/);
});

test("dfw_fema_flood: a blank SFHA flag on Zone X reads as outside the SFHA", async () => {
  const { zone } = await zoneX("AREA OF MINIMAL FLOOD HAZARD", null);
  assert.equal(zone.in_sfha, false);
});

for (const flood_zone of ["AO", "AH"]) {
  test(`dfw_fema_flood: Zone ${flood_zone} is described as shallow flooding`, async () => {
    const { zone } = await lookup({ FLD_ZONE: flood_zone, ZONE_SUBTY: null, SFHA_TF: "T" });
    assert.match(zone.interpretation, /shallow flooding.*REQUIRE flood insurance/);
  });
}
