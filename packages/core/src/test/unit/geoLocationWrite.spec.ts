import {
	mergeGeoLocationUpdate,
	throwIfInvalidGeoLocationWrite,
} from '../../helpers/geoLocation';

describe('mergeGeoLocationUpdate', () => {
	it('turns geoLocation into dotted paths and leaves other fields alone', () => {
		const input = {
			firstName: 'New',
			geoLocation: { city: 'Sofia', loc: { type: 'Point', coordinates: [1, 2] } },
		};

		expect(mergeGeoLocationUpdate(input)).toEqual({
			firstName: 'New',
			'geoLocation.city': 'Sofia',
			'geoLocation.loc': { type: 'Point', coordinates: [1, 2] },
		});
		// the input is not changed
		expect(input.geoLocation.city).toBe('Sofia');
	});

	it('returns an update without a usable geoLocation as it is', () => {
		const noGeoLocation = { firstName: 'New' };
		const nullGeoLocation = { geoLocation: null };

		expect(mergeGeoLocationUpdate(noGeoLocation)).toBe(noGeoLocation);
		expect(mergeGeoLocationUpdate(nullGeoLocation)).toBe(nullGeoLocation);
		expect(mergeGeoLocationUpdate(null)).toBeNull();
		expect(mergeGeoLocationUpdate(undefined)).toBeUndefined();
	});

	it('writes nothing for an empty geoLocation', () => {
		expect(mergeGeoLocationUpdate({ geoLocation: {} })).toEqual({});
	});

	it('lets a dotted path already in the update win', () => {
		expect(
			mergeGeoLocationUpdate({
				geoLocation: { city: 'Sofia' },
				'geoLocation.city': 'Plovdiv',
			}),
		).toEqual({ 'geoLocation.city': 'Plovdiv' });
	});
});
import { point } from './services/geoLocationCases';

describe('throwIfInvalidGeoLocationWrite', () => {
	it('lets a payload without a geoLocation through (nothing is written)', () => {
		for (const input of [
			{},
			{ firstName: 'New' },
			{ geoLocation: undefined },
			{ 'geoLocation.city': 'Sofia', 'geoLocation.house': '1' },
			null,
			undefined,
			'text',
			[],
		]) {
			expect(() => throwIfInvalidGeoLocationWrite(input)).not.toThrow();
		}
	});

	it('lets a valid position through, the borders included', () => {
		for (const [lng, lat] of [
			[23.32, 42.69],
			[0, 0],
			[-180, -90],
			[180, 90],
		]) {
			expect(() =>
				throwIfInvalidGeoLocationWrite({
					geoLocation: { loc: point(lng, lat) },
				}),
			).not.toThrow();
			expect(() =>
				throwIfInvalidGeoLocationWrite({ 'geoLocation.loc': point(lng, lat) }),
			).not.toThrow();
		}
	});

	it('refuses a geoLocation that is null or has no valid loc', () => {
		for (const geoLocation of [
			null,
			{},
			{ city: 'Sofia' },
			{ loc: null },
			{ loc: point(181, 0) },
			{ loc: point(0, -90.5) },
			{ loc: point('1', '2') },
		]) {
			expect(() => throwIfInvalidGeoLocationWrite({ geoLocation })).toThrow(
				'Invalid location',
			);
		}
	});

	it('refuses a bad dotted path into loc', () => {
		expect(() =>
			throwIfInvalidGeoLocationWrite({ 'geoLocation.loc': null }),
		).toThrow('Invalid location');
		expect(() =>
			throwIfInvalidGeoLocationWrite({ 'geoLocation.loc.coordinates': [1, 2] }),
		).toThrow('Invalid location');
		expect(() =>
			throwIfInvalidGeoLocationWrite({ 'geoLocation.loc.type': 'Point' }),
		).toThrow('Invalid location');
	});
});
