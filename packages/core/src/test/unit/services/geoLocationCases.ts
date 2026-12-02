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

/**
 * The ones of `invalidGeoLocations` that an UPDATE refuses: a `loc` that is
 * sent must be valid, and the whole position cannot be `null`. A position
 * without a `loc` is fine on an update (it is merged, see
 * `mergeGeoLocationUpdate`).
 */
export const invalidGeoLocationUpdates: any[] = [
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
	{ loc: point(181, 0) },
	null,
];

/** Each one is refused on a create: a `geoLocation` object must carry a valid `loc`. */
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
