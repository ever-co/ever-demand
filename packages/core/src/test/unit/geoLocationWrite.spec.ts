import {
	mergeGeoLocationUpdate,
	throwIfGeoLocationMergeWithoutStoredLoc,
	throwIfInvalidGeoLocationWrite,
} from '../../helpers/geoLocation';
import { point } from './services/geoLocationCases';

describe('mergeGeoLocationUpdate', () => {
	it('turns geoLocation into dotted paths and leaves other fields alone', () => {
		const input = {
			firstName: 'New',
			geoLocation: {
				city: 'Sofia',
				loc: { type: 'Point', coordinates: [1, 2] },
			},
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

	it('keeps a whole address whole, so it replaces the stored one', () => {
		const wholeAddresses = [
			{
				countryId: 0,
				city: 'Ruse',
				streetAddress: 'Danube',
				house: '5',
				loc: point(25.95, 43.85),
			},
			{
				countryId: null,
				city: '',
				streetAddress: '',
				house: '',
				postcode: '',
				loc: point(0, 0),
			},
		];

		for (const geoLocation of wholeAddresses) {
			const input = { firstName: 'New', geoLocation };

			expect(mergeGeoLocationUpdate(input)).toBe(input);
		}
	});

	it('merges an address with a field missing, or with a dotted path next to it', () => {
		const loc = point(25.95, 43.85);

		expect(
			mergeGeoLocationUpdate({
				geoLocation: {
					countryId: 0,
					city: 'Ruse',
					streetAddress: 'Danube',
					loc,
				},
			}),
		).toEqual({
			'geoLocation.countryId': 0,
			'geoLocation.city': 'Ruse',
			'geoLocation.streetAddress': 'Danube',
			'geoLocation.loc': loc,
		});
		// whole, but written next to a dotted path: merged, as MongoDB refuses
		// `geoLocation` and `geoLocation.notes` in one update
		expect(
			mergeGeoLocationUpdate({
				geoLocation: {
					countryId: 0,
					city: 'Ruse',
					streetAddress: 'Danube',
					house: '5',
					loc,
				},
				'geoLocation.notes': 'gate',
			}),
		).toEqual({
			'geoLocation.notes': 'gate',
			'geoLocation.countryId': 0,
			'geoLocation.city': 'Ruse',
			'geoLocation.streetAddress': 'Danube',
			'geoLocation.house': '5',
			'geoLocation.loc': loc,
		});
	});
});

describe('throwIfGeoLocationMergeWithoutStoredLoc', () => {
	const stored = { geoLocation: { city: 'Sofia', loc: point(23.32, 42.69) } };

	it('lets a merge without loc through when a valid position is stored', () => {
		expect(() =>
			throwIfGeoLocationMergeWithoutStoredLoc(
				{ 'geoLocation.city': 'Plovdiv' },
				stored,
			),
		).not.toThrow();
	});

	it('refuses a merge without loc when no valid position is stored', () => {
		for (const record of [
			null,
			undefined,
			{},
			{ geoLocation: null },
			{ geoLocation: { city: 'Sofia' } },
			{ geoLocation: { loc: point(181, 0) } },
		]) {
			expect(() =>
				throwIfGeoLocationMergeWithoutStoredLoc(
					{ 'geoLocation.city': 'Plovdiv' },
					record,
				),
			).toThrow('Invalid location');
		}
	});

	it('does not need a stored position for a write with its own loc, a whole geoLocation or none', () => {
		for (const update of [
			{ 'geoLocation.loc': point(1, 2), 'geoLocation.city': 'Plovdiv' },
			{ geoLocation: { loc: point(1, 2) } },
			{ firstName: 'New' },
			null,
		]) {
			expect(() =>
				throwIfGeoLocationMergeWithoutStoredLoc(update, {}),
			).not.toThrow();
		}
	});
});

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
