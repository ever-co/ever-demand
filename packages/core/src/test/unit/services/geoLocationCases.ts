// Positions the services that write a `geoLocation` (carrier, store,
// customer) must accept and refuse. Shared by their unit specs.

export const point = (lng: unknown, lat: unknown, type: unknown = 'Point') => ({
	type,
	coordinates: [lng, lat],
});

/** Valid positions, the borders of the globe included. */
export const validGeoLocations: any[] = [
	{ city: 'Sofia', loc: point(23.32, 42.69) },
	{ city: 'West', loc: point(-180, -90) },
	{ city: 'East', loc: point(180, 90) },
	{ city: 'Null Island', loc: point(0, 0) },
];

/** Each one is refused: a `geoLocation` object must carry a valid `loc`. */
export const invalidGeoLocations: any[] = [
	// no loc: written as it is, this would wipe the stored position
	{ city: 'Sofia' },
	{ city: 'Sofia', loc: null },
	{ city: 'Sofia', loc: {} },
	{ city: 'Sofia', loc: { type: 'Point' } },
	{ city: 'Sofia', loc: { type: 'Point', coordinates: [] } },
	{ city: 'Sofia', loc: { type: 'Point', coordinates: [23.32] } },
	{ city: 'Sofia', loc: point(NaN, 42.69) },
	{ city: 'Sofia', loc: point(23.32, Infinity) },
	{ city: 'Sofia', loc: point('23.32', '42.69') },
	{ city: 'Sofia', loc: point(180.0001, 42.69) },
	{ city: 'Sofia', loc: point(-180.0001, 42.69) },
	{ city: 'Sofia', loc: point(23.32, 90.0001) },
	{ city: 'Sofia', loc: point(23.32, -90.0001) },
	{ city: 'Sofia', loc: point(23.32, 42.69, 'Polygon') },
	// the whole position is null
	null,
];
