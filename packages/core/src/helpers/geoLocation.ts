import { isValidGeoPoint } from '@modules/server.common/interfaces/IGeoLocation';

// One validator for the whole repo: `GeoLocation.isLocValid` uses it too.
export { isValidGeoPoint };

/**
 * Throws unless `geoLocation.loc` is a valid GeoJSON point (see
 * `isValidGeoPoint`). A position that is missing, not a number or outside the
 * globe would otherwise be stored, and the distance and delivery-time
 * estimate for every order of that carrier would be computed from it.
 */
export function throwIfInvalidGeoPoint(
	geoLocation: { loc?: unknown } | null | undefined,
): void {
	if (!isValidGeoPoint(geoLocation?.loc)) {
		throw new Error(
			"Invalid location: expected loc { type: 'Point', coordinates: [longitude, latitude] } with longitude from -180 to 180 and latitude from -90 to 90",
		);
	}
}

/**
 * For a create or update object that may carry a `geoLocation`: throws unless
 * the position it writes is a valid GeoJSON point (`throwIfInvalidGeoPoint`).
 *
 * - No `geoLocation` (or `undefined`): nothing is written, the stored
 *   position stays as it is.
 * - A `geoLocation` without a valid `loc`, or `null`: refused. A subdocument
 *   written without `loc` would wipe the stored position.
 * - A dotted path into the position: `geoLocation.loc` must hold a valid
 *   point, and a path inside it (such as `geoLocation.loc.coordinates`) is
 *   refused, as the pair is only checked as a whole. Other paths
 *   (`geoLocation.city`, ...) leave `loc` alone.
 */
export function throwIfInvalidGeoLocationWrite(input: unknown): void {
	if (input == null || typeof input !== 'object' || Array.isArray(input)) {
		return;
	}

	const update = input as Record<string, unknown>;

	if (update.geoLocation !== undefined) {
		throwIfInvalidGeoPoint(update.geoLocation as { loc?: unknown } | null);
	}

	for (const key of Object.keys(update)) {
		if (key === 'geoLocation.loc') {
			throwIfInvalidGeoPoint({ loc: update[key] });
		} else if (key.startsWith('geoLocation.loc.')) {
			throwIfInvalidGeoPoint(undefined);
		}
	}
}
