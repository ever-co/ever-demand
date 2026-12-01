import { ANONYMOUS, gqlData, PyroClient, SOFIA, unique } from './helpers';

/**
 * `invite.getByCode` and `invite.getByLocation` are public socket.io
 * listeners: the shops call them before the customer has an account. They
 * get the caller's JSON as it is, so an operator object where a string
 * belongs (`{ $ne: '' }`) would match any invite and hand out its code and
 * the customer's address, or the nearest invite without its code (skipping
 * the invite-only gate). Only the expected scalar shapes are looked up.
 */
describe('invite lookups (socket.io): no query operators from the caller', () => {
	// the shop: no login
	const shop = new PyroClient();

	/** About 1 km from SOFIA, inside the 50 km an invite code works in */
	const NEAR_SOFIA: [number, number] = [SOFIA[0] + 0.01, SOFIA[1] + 0.006];

	const city = `Sofia ${unique()}`;
	const code = String(1000 + Math.floor(Math.random() * 9000));
	const address = {
		countryId: 33, // Bulgaria
		city,
		streetAddress: 'Vitosha Blvd',
		house: '38',
		apartment: '3',
	};
	let inviteId: string;

	beforeAll(async () => {
		const data = await gqlData<{ createInvite: { id: string } }>(
			`mutation Create($createInput: InviteCreateInput!) {
				createInvite(createInput: $createInput) { id }
			}`,
			{
				createInput: {
					code,
					apartment: address.apartment,
					geoLocation: {
						countryId: address.countryId,
						city: address.city,
						streetAddress: address.streetAddress,
						house: address.house,
						loc: { type: 'Point', coordinates: SOFIA },
					},
				},
			},
		);

		inviteId = data.createInvite.id;
	});

	afterAll(() => {
		shop.close();
	});

	/** The first value the lookup emits, as the shops take it (`first()`). */
	async function firstValue(method: string, info: unknown) {
		const lookup = await shop.observe('invite', method, info);

		try {
			return await lookup.next();
		} finally {
			lookup.unsubscribe();
		}
	}

	it('finds the invite of an exact address', async () => {
		const invite = await firstValue('getByLocation', address);

		expect(invite).toMatchObject({ _id: inviteId, code });
	});

	it('finds the invite of an exact code near its address', async () => {
		const invite = await firstValue('getByCode', {
			inviteCode: code,
			location: { type: 'Point', coordinates: NEAR_SOFIA },
		});

		expect(invite).toMatchObject({ _id: inviteId, code });
	});

	it('does not hand out an invite for operators in place of the address', async () => {
		const invite = await firstValue('getByLocation', {
			city: { $ne: null },
			streetAddress: { $ne: null },
			house: { $ne: null },
			countryId: { $gte: 0 },
			apartment: { $nin: [] },
		});

		expect(invite).toBeNull();
	});

	it('does not hand out an invite for one operator in the address', async () => {
		const invite = await firstValue('getByLocation', {
			...address,
			apartment: { $ne: 'none' },
		});

		expect(invite).toBeNull();
	});

	it('does not hand out the nearest invite for an operator in place of the code', async () => {
		const invite = await firstValue('getByCode', {
			inviteCode: { $ne: '' },
			location: { type: 'Point', coordinates: NEAR_SOFIA },
		});

		expect(invite).toBeNull();
	});

	it('still finds the invite through the typed GraphQL queries', async () => {
		const data = await gqlData<{
			byCode: { id: string } | null;
			byLocation: { id: string } | null;
		}>(
			`query Lookups($byCode: InviteByCodeInput!, $byLocation: InviteByLocationInput) {
				byCode: getInviteByCode(info: $byCode) { id }
				byLocation: getInviteByLocation(info: $byLocation) { id }
			}`,
			{
				byCode: {
					inviteCode: code,
					location: { type: 'Point', coordinates: NEAR_SOFIA },
				},
				byLocation: address,
			},
			ANONYMOUS,
		);

		expect(data.byCode).toEqual({ id: inviteId });
		expect(data.byLocation).toEqual({ id: inviteId });
	});
});
