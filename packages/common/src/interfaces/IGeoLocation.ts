import { DBCreateObject, DBRawObject, PyroObjectId } from '../@pyro/db';
import { Country } from '../entities/GeoLocation';

export interface ILocation {
	type: 'Point';
	coordinates: [number, number];
}

/**
 * True only for a GeoJSON point `{ type: 'Point', coordinates: [lng, lat] }`
 * whose longitude is a finite number from -180 to 180 and whose latitude is a
 * finite number from -90 to 90. Numeric strings are not accepted. A swapped
 * pair is caught only when the latitude ends up outside -90 to 90.
 * `GeoLocation.isLocValid` and the server checks (core
 * `helpers/geoLocation.ts`) both use this one function.
 */
export function isValidGeoPoint(loc: unknown): loc is ILocation {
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

export interface IAddress {
	countryId: Country | null;
	city: string | null;
	postcode?: string | null;
	notes?: string | null;
	streetAddress: string | null;
	house: string | null;
}

export function getEmptyAddress(): IAddress {
	return {
		countryId: null,
		city: '',
		postcode: '',
		notes: '',
		streetAddress: '',
		house: '',
	};
}

export interface IGeoLocationCreateObject extends IAddress, DBCreateObject {
	loc: ILocation;
}

export interface IGeolocationUpdateObject {
	countryId?: Country | null;
	city?: string | null;
	postcode?: string | null;
	notes?: string | null;
	streetAddress?: string | null;
	house?: string | null;
	loc?: ILocation;
}

interface IGeoLocation extends DBRawObject, IGeoLocationCreateObject {
	_id: PyroObjectId;
	_createdAt: Date | string;
	_updatedAt: Date | string;
}

export default IGeoLocation;
