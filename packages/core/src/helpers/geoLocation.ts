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
 * For an UPDATE object: turns a partial `geoLocation` sub-document into dotted
 * `geoLocation.<field>` paths, so the write is a `$set` of just those fields.
 * Written as a whole sub-document, `{ geoLocation: { loc } }` would replace the
 * stored one and wipe its city, street, house, postcode and country.
 *
 * - No `geoLocation`, or one that is not a plain object (`null`, ...): the
 *   input is returned as it is (`throwIfInvalidGeoLocationWrite` refuses
 *   `null`).
 * - A field sent as `undefined` is left out; one sent as `null` is written as
 *   `null`.
 * - A dotted `geoLocation.<field>` already in the input wins over the same
 *   field inside `geoLocation`.
 * - A field name with a `.` or starting with `$` is refused, as it would
 *   reach into other paths or be read as an operator.
 *
 * Returns a new object; the input is not changed. Do not use it for a create:
 * a new document has no stored position to merge into.
 */
export function mergeGeoLocationUpdate<T>(input: T): T {
	if (input == null || typeof input !== 'object' || Array.isArray(input)) {
		return input;
	}

	const { geoLocation, ...rest } = input as Record<string, unknown>;

	if (
		geoLocation == null ||
		typeof geoLocation !== 'object' ||
		Array.isArray(geoLocation)
	) {
		return input;
	}

	const merged: Record<string, unknown> = { ...rest };

	for (const [field, value] of Object.entries(geoLocation)) {
		if (field.includes('.') || field.startsWith('$')) {
			throw new Error(`Invalid geoLocation field: ${field}`);
		}

		const path = `geoLocation.${field}`;

		if (value !== undefined && !(path in merged)) {
			merged[path] = value;
		}
	}

	return merged as T;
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
