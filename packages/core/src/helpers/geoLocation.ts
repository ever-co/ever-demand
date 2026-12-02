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
 * The fields of a whole address: a `geoLocation` that sends every one of them
 * is a new address (see `mergeGeoLocationUpdate`).
 */
const WHOLE_ADDRESS_FIELDS = [
	'countryId',
	'city',
	'streetAddress',
	'house',
	'loc',
] as const;

/**
 * For an UPDATE object: turns a partial `geoLocation` sub-document into dotted
 * `geoLocation.<field>` paths, so the write is a `$set` of just those fields.
 * Written as a whole sub-document, `{ geoLocation: { loc } }` would replace the
 * stored one and wipe its city, street, house, postcode and country.
 *
 * - No `geoLocation`, or one that is not a plain object (`null`, ...): the
 *   input is returned as it is (`throwIfInvalidGeoLocationWrite` refuses
 *   `null`).
 * - A whole address (country, city, street, house and `loc` all sent, and no
 *   dotted `geoLocation.<field>` next to it): the input is returned as it is,
 *   so the address replaces the stored one as before. The admin and merchant
 *   forms leave out a postcode they cleared, and the shop apps send a new
 *   address without the old postcode and notes: merged, the stored ones
 *   would stay with the new address.
 * - A field sent as `undefined` is left out; one sent as `null` is written as
 *   `null`.
 * - A dotted `geoLocation.<field>` already in the input wins over the same
 *   field inside `geoLocation`.
 * - A field name with a `.` or starting with `$` is refused, as it would
 *   reach into other paths or be read as an operator.
 *
 * Returns a new object; the input is not changed. Do not use it for a create:
 * a new document has no stored position to merge into. A merge without `loc`
 * needs a stored position: see `throwIfGeoLocationMergeWithoutStoredLoc`.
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

	const isWholeAddress = WHOLE_ADDRESS_FIELDS.every(
		(field) =>
			(geoLocation as Record<string, unknown>)[field] !== undefined,
	);
	const hasDottedPath = Object.keys(rest).some((key) =>
		key.startsWith('geoLocation.'),
	);

	if (isWholeAddress && !hasDottedPath) {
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
 * For a merged UPDATE (see `mergeGeoLocationUpdate`), with the record as it is
 * stored: a write of `geoLocation.<field>` paths without `geoLocation.loc`
 * keeps the stored position, so the record must have a valid one. Without it
 * (a carrier registered without a geoLocation, ...) the write would create a
 * position with a city but no `loc`, which the position checks refuse
 * everywhere else.
 */
export function throwIfGeoLocationMergeWithoutStoredLoc(
	update: unknown,
	stored: { geoLocation?: { loc?: unknown } | null } | null | undefined,
): void {
	if (update == null || typeof update !== 'object' || Array.isArray(update)) {
		return;
	}

	const keys = Object.keys(update);

	if (
		keys.some((key) => key.startsWith('geoLocation.')) &&
		!keys.includes('geoLocation.loc')
	) {
		throwIfInvalidGeoPoint(stored?.geoLocation);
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
