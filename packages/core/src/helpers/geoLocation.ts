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
