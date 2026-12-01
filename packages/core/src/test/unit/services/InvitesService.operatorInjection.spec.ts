import 'reflect-metadata';
import sift from 'sift';
import { firstValueFrom, Observable } from 'rxjs';

// `invite.getByCode` and `invite.getByLocation` are public socket.io listeners
// (socket-access.ts) and get the caller's JSON as it is. Keep the heavy
// service graph (mongoose models, env, router wiring) out of this unit test:
// the DBService base is a stub over the invites seeded below, and `findOne`
// applies its filter with sift, the way MongoDB would, so an operator object
// a socket client sends where a string belongs behaves as in MongoDB. sift
// does not know `$near`: the stub checks it with the distance MongoDB uses.
let mockInvites: any[] = [];

const mockFindOne = jest.fn(async (conditions: Record<string, any>) => {
	return (
		mockInvites.find((invite) => mockMatches(invite, conditions)) ?? null
	);
});

function mockMatches(invite: any, conditions: Record<string, any>): boolean {
	const { 'geoLocation.loc': loc, ...rest } = conditions;

	if (loc !== undefined) {
		const { $geometry, $maxDistance } = loc.$near;
		const { default: Utils } = jest.requireActual(
			'@modules/server.common/utils',
		);

		// km -> meters, as InvitesService compares them
		if (
			!(
				Utils.getLocDistance(invite.geoLocation.loc, $geometry) *
					1000 <=
				$maxDistance
			)
		) {
			return false;
		}
	}

	return sift(rest)(invite);
}

jest.mock('@pyro/io', () => ({
	asyncListener: () => () => undefined,
	observableListener: () => () => undefined,
	routerName: () => () => undefined,
}));
jest.mock('@pyro/db-server', () => {
	const { Subject } = jest.requireActual('rxjs');

	return {
		DBService: class {
			existence = new Subject();

			findOne(conditions: Record<string, any>) {
				return mockFindOne(conditions);
			}
		},
		ExistenceEventType: { Created: 0, Updated: 1, Removed: 2 },
	};
});
jest.mock('../../../env', () => ({
	env: { FAKE_INVITE_CODE: 0, SETTING_INVITES_ENABLED: false },
}));
jest.mock('../../../helpers/Log', () => ({
	createEverLogger: () => ({ info: jest.fn(), error: jest.fn() }),
}));
jest.mock('@faker-js/faker', () => ({ faker: {} }));

import { Country } from '@modules/server.common/entities/GeoLocation';
import { InvitesService } from '../../../services/invites/InvitesService';

/** A point in Sofia, [lng, lat] */
const SOFIA: [number, number] = [23.3219, 42.6977];
/** About 1 km from SOFIA, inside the 50 km an invite code works in */
const NEAR_SOFIA: [number, number] = [23.3319, 42.7037];
/** Plovdiv, about 130 km from SOFIA */
const PLOVDIV: [number, number] = [24.7453, 42.1354];

function sofiaInvite() {
	return {
		_id: 'invite-1',
		code: '2446',
		apartment: '3',
		isDeleted: false,
		geoLocation: {
			countryId: Country.BG,
			city: 'Sofia',
			streetAddress: 'Vitosha Blvd',
			house: '38',
			postcode: '1000',
			loc: { type: 'Point', coordinates: SOFIA },
		},
	};
}

/** The address of sofiaInvite(), as the shops send it (IEnterByLocation) */
function sofiaAddress(): Record<string, unknown> {
	return {
		countryId: Country.BG,
		city: 'Sofia',
		streetAddress: 'Vitosha Blvd',
		house: '38',
		apartment: '3',
	};
}

describe('InvitesService: the public invite lookups take no query operators', () => {
	let service: InvitesService;

	/** The first value the lookup emits, as the shops take it (`first()`). */
	const firstValue = (lookup: Observable<any>) => firstValueFrom(lookup);

	beforeEach(() => {
		mockInvites = [sofiaInvite()];
		mockFindOne.mockClear();
		service = new InvitesService();
	});

	describe('getByLocation', () => {
		it('finds the invite of an exact address', async () => {
			const invite = await firstValue(
				service.getByLocation(sofiaAddress() as any),
			);

			expect(invite).toMatchObject({ _id: 'invite-1', code: '2446' });
		});

		it('matches each value of the address with $eq', async () => {
			await firstValue(
				service.getByLocation({
					...sofiaAddress(),
					postcode: '1000',
				} as any),
			);

			expect(mockFindOne).toHaveBeenCalledTimes(1);
			expect(mockFindOne.mock.calls[0][0]).toEqual({
				'geoLocation.city': { $eq: 'Sofia' },
				'geoLocation.streetAddress': { $eq: 'Vitosha Blvd' },
				'geoLocation.house': { $eq: '38' },
				'geoLocation.countryId': { $eq: Country.BG },
				'geoLocation.postcode': { $eq: '1000' },
				apartment: { $eq: '3' },
				isDeleted: { $eq: false },
			});
		});

		it('does not match on the postcode when none is given', async () => {
			await firstValue(
				service.getByLocation({
					...sofiaAddress(),
					postcode: null,
				} as any),
			);

			expect(mockFindOne.mock.calls[0][0]).not.toHaveProperty(
				'geoLocation.postcode',
			);
		});

		it('takes the country id as digits too (the shop-web country select), as a number', async () => {
			const invite = await firstValue(
				service.getByLocation({
					...sofiaAddress(),
					countryId: String(Country.BG),
				} as any),
			);

			expect(invite).toMatchObject({ _id: 'invite-1' });
			expect(mockFindOne.mock.calls[0][0]).toMatchObject({
				'geoLocation.countryId': { $eq: Country.BG },
			});
		});

		it('does not hand out an invite for operators in place of the whole address', async () => {
			// one invite (its code and the customer's address) per call; with
			// $nin over the apartments seen so far, every invite in turn
			const invite = await firstValue(
				service.getByLocation({
					city: { $ne: null },
					streetAddress: { $ne: null },
					house: { $ne: null },
					countryId: { $gte: 0 },
					apartment: { $nin: [] },
				} as any),
			);

			expect(invite).toBeNull();
			expect(mockFindOne).not.toHaveBeenCalled();
		});

		it.each([
			['city', { $ne: null }],
			['streetAddress', { $exists: true }],
			['house', { $regex: '.*' }],
			['house', { $gt: '' }],
			['apartment', { $nin: ['1', '2'] }],
			['apartment', { $in: ['3'] }],
			['countryId', { $gte: 0 }],
			['countryId', { $ne: -1 }],
			['postcode', { $ne: 'unknown' }],
		])(
			'refuses %s as an operator object (%j) without querying',
			async (field, operator) => {
				const invite = await firstValue(
					service.getByLocation({
						...sofiaAddress(),
						[field]: operator,
					} as any),
				);

				expect(invite).toBeNull();
				expect(mockFindOne).not.toHaveBeenCalled();
			},
		);

		it.each([
			['no input', undefined],
			['a string', 'Sofia'],
			['an array', [sofiaAddress()]],
			['no city', { ...sofiaAddress(), city: undefined }],
			['a null apartment', { ...sofiaAddress(), apartment: null }],
			['a house number', { ...sofiaAddress(), house: 38 }],
			['an array of cities', { ...sofiaAddress(), city: ['Sofia'] }],
			['no country', { ...sofiaAddress(), countryId: null }],
			['a country name', { ...sofiaAddress(), countryId: 'BG' }],
			[
				'a country in exponent form',
				{ ...sofiaAddress(), countryId: '3e1' },
			],
			['a postcode number', { ...sofiaAddress(), postcode: 1000 }],
		])('emits null for %s', async (_case, info) => {
			const invite = await firstValue(service.getByLocation(info as any));

			expect(invite).toBeNull();
			expect(mockFindOne).not.toHaveBeenCalled();
		});

		it('still emits an invite created later at the address', async () => {
			mockInvites = [];
			const values: any[] = [];
			const subscription = service
				.getByLocation(sofiaAddress() as any)
				.subscribe((value) => values.push(value));

			await new Promise((resolve) => setImmediate(resolve));
			(service as any).existence.next({
				type: 0,
				value: sofiaInvite(),
			});
			subscription.unsubscribe();

			expect(values).toEqual([null, sofiaInvite()]);
		});
	});

	describe('getByCode', () => {
		const near = { type: 'Point', coordinates: NEAR_SOFIA };

		it('finds the invite of an exact code near its address', async () => {
			const invite = await firstValue(
				service.getByCode({
					inviteCode: '2446',
					location: near,
				} as any),
			);

			expect(invite).toMatchObject({ _id: 'invite-1', code: '2446' });
		});

		it('matches the code with $eq, within 50 km of the caller', async () => {
			await firstValue(
				service.getByCode({
					inviteCode: '2446',
					location: near,
				} as any),
			);

			expect(mockFindOne).toHaveBeenCalledTimes(1);
			expect(mockFindOne.mock.calls[0][0]).toEqual({
				code: { $eq: '2446' },
				'geoLocation.loc': {
					$near: {
						$geometry: { type: 'Point', coordinates: NEAR_SOFIA },
						$maxDistance: 50000,
					},
				},
				isDeleted: { $eq: false },
			});
		});

		it('does not find the invite far from its address', async () => {
			const invite = await firstValue(
				service.getByCode({
					inviteCode: '2446',
					location: { type: 'Point', coordinates: PLOVDIV },
				} as any),
			);

			expect(invite).toBeNull();
		});

		it.each([
			['$ne', { $ne: '' }],
			['$gt', { $gt: '' }],
			['$regex', { $regex: '.*' }],
			['$exists', { $exists: true }],
			['$in', { $in: ['2446', '1001'] }],
			['$nin', { $nin: [] }],
		])(
			'does not hand out the nearest invite for an inviteCode %s operator',
			async (_operator, inviteCode) => {
				// skips the invite-only gate: an invite without knowing a code
				const invite = await firstValue(
					service.getByCode({ inviteCode, location: near } as any),
				);

				expect(invite).toBeNull();
				expect(mockFindOne).not.toHaveBeenCalled();
			},
		);

		it.each([
			['no input', undefined],
			['a code number', { inviteCode: 2446, location: near }],
			['an array of codes', { inviteCode: ['2446'], location: near }],
			['no location', { inviteCode: '2446' }],
			[
				'coordinates as strings',
				{
					inviteCode: '2446',
					location: {
						type: 'Point',
						coordinates: ['23.33', '42.70'],
					},
				},
			],
			[
				'three coordinates',
				{
					inviteCode: '2446',
					location: {
						type: 'Point',
						coordinates: [...NEAR_SOFIA, 0],
					},
				},
			],
			[
				'one coordinate',
				{
					inviteCode: '2446',
					location: { type: 'Point', coordinates: [23.33] },
				},
			],
			[
				'coordinates as an operator object',
				{
					inviteCode: '2446',
					location: { type: 'Point', coordinates: { $ne: null } },
				},
			],
			[
				'a null coordinate',
				{
					inviteCode: '2446',
					location: { type: 'Point', coordinates: [23.33, null] },
				},
			],
		])('emits null for %s', async (_case, info) => {
			const invite = await firstValue(service.getByCode(info as any));

			expect(invite).toBeNull();
			expect(mockFindOne).not.toHaveBeenCalled();
		});

		it('looks up the fake invite code anywhere (FAKE_INVITE_CODE)', async () => {
			mockInvites = [{ ...sofiaInvite(), code: '0' }];

			const invite = await firstValue(
				service.getByCode({
					inviteCode: '0',
					location: { type: 'Point', coordinates: PLOVDIV },
				} as any),
			);

			expect(invite).toMatchObject({ _id: 'invite-1', code: '0' });
			expect(mockFindOne.mock.calls[0][0]).toEqual({
				code: { $eq: '0' },
				isDeleted: { $eq: false },
			});
		});

		it('still emits an invite created later with the code near the caller', async () => {
			mockInvites = [];
			const values: any[] = [];
			const subscription = service
				.getByCode({ inviteCode: '2446', location: near } as any)
				.subscribe((value) => values.push(value));

			await new Promise((resolve) => setImmediate(resolve));
			(service as any).existence.next({
				type: 0,
				value: { ...sofiaInvite(), code: '9999' },
			});
			(service as any).existence.next({
				type: 0,
				value: sofiaInvite(),
			});
			subscription.unsubscribe();

			expect(values).toEqual([null, sofiaInvite()]);
		});
	});
});
