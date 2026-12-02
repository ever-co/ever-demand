/**
 * True only for a GeoJSON point `{ type: 'Point', coordinates: [lng, lat] }`
 * whose longitude is a finite number from -180 to 180 and whose latitude is a
 * finite number from -90 to 90. Numeric strings are not accepted.
 */
export function isValidGeoPoint(loc: unknown): boolean {
	if (loc == null || typeof loc !== 'object') {
		return false;
	}

	const { type, coordinates } = loc as {
		type?: unknown;
		coordinates?: unknown;
	};

	if (type !== 'Point' || !Array.isArray(coordinates)) {
		return false;
	}

	if (coordinates.length !== 2) {
		return false;
	}

	const [lng, lat] = coordinates;

	return (
		typeof lng === 'number' &&
		typeof lat === 'number' &&
		Number.isFinite(lng) &&
		Number.isFinite(lat) &&
		lng >= -180 &&
		lng <= 180 &&
		lat >= -90 &&
		lat <= 90
	);
}

/**
 * Throws unless `geoLocation.loc` is a valid GeoJSON point (see
 * `isValidGeoPoint`). A position that is missing, not a number or outside the
 * globe would otherwise be stored, and the distance and delivery-time
 * estimate for every order of that carrier would be computed from it.
 */
export function throwIfInvalidGeoPoint(
	geoLocation: { loc?: unknown } | null | undefined
): void {
	if (!isValidGeoPoint(geoLocation?.loc)) {
		throw new Error(
			"Invalid location: expected loc { type: 'Point', coordinates: [longitude, latitude] } with longitude from -180 to 180 and latitude from -90 to 90"
		);
	}
}
