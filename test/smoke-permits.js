/**
 * dfw_permits smoke test (live network). Run: node test/smoke-permits.js
 */
import { dfwPermits } from "../tools/civic/dfw-permits.js";

try {
  const start = Date.now();
  const res = await dfwPermits.handler({ street: "Main", limit: 5 });
  if (res.isError) throw new Error(res.content[0].text.slice(0, 300));
  const json = JSON.parse(res.content[1].text);
  if (!Array.isArray(json.results)) throw new Error("no results array");
  if (json.count === 0) throw new Error("zero permits for street=\"Main\" is implausible -- dataset may be stale or query broken");
  console.log(`permits smoke: street=Main -> ${json.count} permits in ${Date.now() - start}ms`);
  const r = json.results[0];
  console.log(`  sample: ${r.permit_no} ${r.permit_type} @ ${r.address} filed ${r.file_date} status=${r.status}`);

  const dalStart = Date.now();
  const dalRes = await dfwPermits.handler({ city: "dallas", limit: 5 });
  if (dalRes.isError) throw new Error(dalRes.content[0].text.slice(0, 300));
  const dalJson = JSON.parse(dalRes.content[1].text);
  if (dalJson.count === 0) throw new Error("dallas: zero recent permits is implausible -- feed may have died again");
  if (dalJson.notes.some((n) => /paused/.test(n))) throw new Error(`dallas: ${dalJson.notes.join(" ")}`);
  const dr = dalJson.results[0];
  console.log(`permits smoke: dallas recent -> ${dalJson.count} permits in ${Date.now() - dalStart}ms`);
  console.log(`  sample: ${dr.permit_no} ${dr.permit_type} @ ${dr.address} issued ${dr.issued_date}`);
  const dalAddr = await dfwPermits.handler({ city: "dallas", address: "Ridgeside Dr", limit: 3 });
  const dalAddrJson = JSON.parse(dalAddr.content[1].text);
  if (dalAddrJson.count === 0) throw new Error('dallas: zero permits for "Ridgeside Dr" is implausible');
  console.log(`  dallas address="Ridgeside Dr" -> ${dalAddrJson.count} permits, newest ${dalAddrJson.results[0].issued_date}`);

  const mckStart = Date.now();
  const mckRes = await dfwPermits.handler({ city: "mckinney", address: "216 W Virginia St", limit: 5 });
  if (mckRes.isError) throw new Error(mckRes.content[0].text.slice(0, 300));
  const mckJson = JSON.parse(mckRes.content[1].text);
  if (!Array.isArray(mckJson.results)) throw new Error("mckinney: no results array");
  if (mckJson.count === 0) throw new Error('mckinney: zero permits for "216 W Virginia St" is implausible -- dataset may be stale or query broken');
  console.log(`permits smoke: mckinney address="216 W Virginia St" -> ${mckJson.count} permits in ${Date.now() - mckStart}ms`);
  const mr = mckJson.results[0];
  console.log(`  sample: ${mr.permit_no} ${mr.permit_type} @ ${mr.address} filed(from case #) ${mr.filed_from_case_number} status=${mr.status}`);

  const mckMissingAddr = await dfwPermits.handler({ city: "mckinney" });
  if (!mckMissingAddr.structuredContent?.not_covered) throw new Error("mckinney without address should be refused, was not");
  console.log("  mckinney without address correctly refused (not_covered=true)");

  const arlStart = Date.now();
  const arlRes = await dfwPermits.handler({ city: "arlington", address: "4501 W Pleasant Ridge Road", limit: 5 });
  if (arlRes.isError) throw new Error(arlRes.content[0].text.slice(0, 300));
  const arlJson = JSON.parse(arlRes.content[1].text);
  if (!Array.isArray(arlJson.results)) throw new Error("arlington: no results array");
  if (arlJson.count === 0) throw new Error('arlington: zero permits for "4501 W Pleasant Ridge Road" is implausible -- dataset may be stale or query broken');
  console.log(`permits smoke: arlington address="4501 W Pleasant Ridge Road" -> ${arlJson.count} permits in ${Date.now() - arlStart}ms`);
  const ar = arlJson.results[0];
  console.log(`  sample: ${ar.permit_id} ${ar.permit_type} @ ${ar.address} issued ${ar.issue_date} status=${ar.status}`);

  console.log("OK");
  process.exit(0);
} catch (err) {
  console.error(`FAIL: ${err?.message ?? err}`);
  process.exit(1);
}
