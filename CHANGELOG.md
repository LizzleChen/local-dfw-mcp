# Changelog

Assembled from the per-version files in [`changelog/`](changelog/), which
carry the full "why" behind each release (dead upstream datasets, frozen
city pipelines, source-selection rationale). Newest first.

## [v0.2.7](changelog/v0.2.7.md) — 2026-12-22

`dfw_fema_flood` fix: Zone X summaries follow FEMA's subtype, so 0.2%
annual-chance and levee-protected areas are no longer described as minimal
flood hazard. Also corrects blank SFHA flags and the AO/AH wording.

## [v0.2.6](changelog/v0.2.6.md) — 2026-12-19

Dallas building permits in `dfw_permits` (the city's feed revived), Dallas
closures read from live ArcGIS layers plus traffic control permits, and
Fort Worth permits merge the per-parcel copies upstream repeats.

## [v0.2.5](changelog/v0.2.5.md) — 2026-12-19

Maintenance release from a freshness sweep: `dfw_appraisal` labels values
with each record's own tax year (TxGIO's 2026 roll is out), `dfw_traffic`
flags the paused Dallas closures feed, and server instructions drop the
parked `property_360` promise. No new tools or sources.

## [v0.2.4](changelog/v0.2.4.md) — 2026-07-18

Agent-ergonomics release: machine-readable error contracts
(`reason` + `recovery` on every error path), full `.describe()` coverage
with behavioral caveats, cross-tool routing in tool descriptions, README
chain documentation, and this changelog convention. No new data sources.

## [v0.2.3](changelog/v0.2.3.md) — 2026-07-18

Fort Worth + metro-city release: new `dfw_permits` and `dfw_code_cases`
tools (Fort Worth / McKinney / Arlington), Fort Worth + Denton branches on
`dfw_crime`, Arlington closures in `dfw_traffic`, CKAN adapter. Dallas
permits/code and all of Irving deliberately not wired (stale/frozen
upstreams — refusing beats serving stale data).

## [v0.2.2](changelog/v0.2.2.md) — 2026-07-15

`dfw_traffic`: Fort Worth incidents, Dallas ROW closures, TxDOT AADT counts
and construction projects. Includes the Dallas dead-Socrata-shell detective
work and the AADT null-field handling.

## [v0.2.1](changelog/v0.2.1.md) — 2026-07-08

`dfw_appraisal` via TxGIO StratMap statewide parcels (keyless, 2025
certified roll, geocode-then-identify — no owner search by design).

## [v0.2.0](changelog/v0.2.0.md) — 2026-07-08

`dfw_events`: five city calendars + optional free Ticketmaster tier. The
"local guide" repositioning.

## [v0.1.1](changelog/v0.1.1.md) — 2026-07-07

First published release: nine tools, metro router with wrong-city refusals,
verified-source registry. (v0.1.0 was burned by the MCP Registry's
case-sensitive namespace check.)
