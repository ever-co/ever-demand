import { MongoClient, ObjectId } from 'mongodb';
import {
	ANONYMOUS,
	createCarrier,
	createWarehouse,
	defaultAdminToken,
	gql,
	gqlData,
	PyroClient,
	unique,
} from './helpers';
import { DB_NAME, MONGO_URL } from './server';

/**
 * A store login (the merchant app) changes its own carriers only. Any store's
 * login used to change every carrier of the tenant with the GraphQL
 * updateCarrier and updateCarrierStatus: rename it so it can no longer log in,
 * deactivate or block it, or fill its skippedOrderIds so it gets no work. The
 * resolver only checked that the carrier exists (T-3002). updateCarrierStatus
 * also answered null and dropped its error. The same login also removed every
 * carrier: removeCarrier deletes the record, so the carrier can no longer log
 * in, and removeCarriersByIds marks a whole list deleted (T-3012).
 *
 * A store's own carrier is one an admin assigned to it (its carriersIds lists
 * the exact id) or one its login registered (T-3025), while it has restricted
 * carriers, and that no other store (not deleted) lists. A store writes its
 * own usedCarriersIds (warehouse.save), so listing a carrier proves nothing
 * (store-claimed-carrier.e2e-spec.ts). Admins still change every carrier of
 * their tenant.
 *
 * The calls go through the GraphQL API and the socket.io routers the apps use,
 * with each login; the database is the judge.
 */
describe("a store login and another store's carrier", () => {
	/** CarrierStatus.Online / Offline / Blocked */
	const ONLINE = 0;
	const OFFLINE = 1;
	const BLOCKED = 2;

	let mongo: MongoClient;

	const mutations = {
		updateCarrier: `mutation U($id: String!, $updateInput: CarrierUpdateInput!) {
			updateCarrier(id: $id, updateInput: $updateInput) { id }
		}`,
		updateCarrierStatus: `mutation S($id: String!, $status: CarrierStatus) {
			updateCarrierStatus(id: $id, status: $status) { id status }
		}`,
		removeCarrier: `mutation R($id: String!) {
			removeCarrier(id: $id)
		}`,
		removeCarriersByIds: `mutation RM($ids: [String!]!) {
			removeCarriersByIds(ids: $ids)
		}`,
	};

	/** A new store and its login token. */
	async function storeWithLogin(overrides: Record<string, unknown> = {}) {
		const warehouse = await createWarehouse(undefined, overrides);
		const { warehouseLogin } = await gqlData<{
			warehouseLogin: { token: string };
		}>(
			`mutation Login($username: String!) {
				warehouseLogin(username: $username, password: "store-password") { token }
			}`,
			{ username: warehouse.username },
			ANONYMOUS,
		);

		return { warehouseId: warehouse.id, token: warehouseLogin.token };
	}

	/** Logs a carrier in; the token, or null when the login is refused. */
	async function carrierLogin(username: string): Promise<string | null> {
		const { carrierLogin } = await gqlData<{
			carrierLogin: { token: string } | null;
		}>(
			`mutation Login($username: String!) {
				carrierLogin(username: $username, password: "carrier-password") { token }
			}`,
			{ username },
			ANONYMOUS,
		);

		return carrierLogin?.token ?? null;
	}

	/** What the carrier writes change on a carrier, from the database. */
	async function savedCarrier(carrierId: string) {
		const carrier = await mongo
			.db(DB_NAME)
			.collection('carriers')
			.findOne({ _id: new ObjectId(carrierId) });

		return {
			firstName: carrier!.firstName,
			username: carrier!.username,
			status: carrier!.status,
			isActive: carrier!.isActive,
			devicesIds: (carrier!.devicesIds ?? []).map(String),
			skippedOrderIds: (carrier!.skippedOrderIds ?? []).map(String),
		};
	}

	/** The whole carrier record from the database; null once it is deleted. */
	const storedCarrier = (carrierId: string) =>
		mongo
			.db(DB_NAME)
			.collection('carriers')
			.findOne({ _id: new ObjectId(carrierId) });

	/** The carriers a store lists, from the database. */
	async function savedStoreCarriers(warehouseId: string) {
		const store = await mongo
			.db(DB_NAME)
			.collection('warehouses')
			.findOne({ _id: new ObjectId(warehouseId) });

		return {
			hasRestrictedCarriers: store!.hasRestrictedCarriers,
			usedCarriersIds: store!.usedCarriersIds,
		};
	}

	/** The error message of a GraphQL call, or `done` when it succeeded. */
	const gqlOutcome = async (
		query: string,
		variables: Record<string, unknown>,
		token: string,
	) => {
		const res = await gql(query, variables, token);

		return res.errors?.[0]?.message ?? 'done';
	};

	/** Both carrier writes of the merchant app, each on `carrierId`. */
	async function bothWrites(carrierId: string, token: string) {
		return [
			[
				'updateCarrier',
				await gqlOutcome(
					mutations.updateCarrier,
					{
						id: carrierId,
						updateInput: {
							username: `mallory_${unique()}`,
							firstName: 'Mallory',
							status: BLOCKED,
							isActive: false,
							devicesIds: [],
							skippedOrderIds: [new ObjectId().toHexString()],
						},
					},
					token,
				),
			],
			[
				'updateCarrierStatus',
				await gqlOutcome(
					mutations.updateCarrierStatus,
					{ id: carrierId, status: 'Blocked' },
					token,
				),
			],
		];
	}

	/** Both writes refused: the store's own carriers only. */
	const refused = (carrierId: string) => [
		[
			'updateCarrier',
			`Not allowed: carrier ${carrierId} is not this store's carrier`,
		],
		[
			'updateCarrierStatus',
			`Not allowed: carrier ${carrierId} is not this store's carrier`,
		],
	];

	beforeAll(async () => {
		mongo = await MongoClient.connect(MONGO_URL);
	});

	afterAll(async () => {
		await mongo?.close();
	});

	it("refuses store B's login on store A's carrier, even once store B lists it itself, and the carrier stays the same", async () => {
		const carrier = await createCarrier();
		await storeWithLogin({
			hasRestrictedCarriers: true,
			usedCarriersIds: [carrier.id],
		});
		const B = await storeWithLogin({ hasRestrictedCarriers: true });
		const merchantAppB = new PyroClient({ token: B.token });

		try {
			const before = await savedCarrier(carrier.id);

			expect(await bothWrites(carrier.id, B.token)).toEqual(
				refused(carrier.id),
			);

			// store B lists store A's carrier itself (as the merchant app's
			// "add carriers" does), and also by an upper-case spelling of its
			// id, which MongoDB reads as the same carrier
			const alias = carrier.id.toUpperCase();
			const store = await merchantAppB.observe<Record<string, any>>(
				'warehouse',
				'get',
				B.warehouseId,
				true,
			);
			const copy = await store.next();
			store.unsubscribe();
			await merchantAppB.call(
				'warehouse',
				'save',
				{
					...copy,
					hasRestrictedCarriers: true,
					usedCarriersIds: [carrier.id, alias],
				},
				B.token,
			);
			expect(await savedStoreCarriers(B.warehouseId)).toEqual({
				hasRestrictedCarriers: true,
				usedCarriersIds: [carrier.id, alias],
			});

			expect(await bothWrites(carrier.id, B.token)).toEqual(
				refused(carrier.id),
			);
			expect(await bothWrites(alias, B.token)).toEqual(refused(alias));

			expect(await savedCarrier(carrier.id)).toEqual(before);
			expect(before).toMatchObject({
				firstName: 'Carl',
				username: carrier.username,
				// new carriers start offline
				status: OFFLINE,
				isActive: true,
				skippedOrderIds: [],
			});
			// the carrier still logs in with its own username
			expect(await carrierLogin(carrier.username)).toEqual(
				expect.any(String),
			);
		} finally {
			merchantAppB.close();
		}
	});

	it('refuses a store login on a carrier no store has, or that it lists without restricted carriers', async () => {
		const unlisted = await createCarrier();
		const listed = await createCarrier();
		// has restricted carriers, but lists none
		const restricted = await storeWithLogin({
			hasRestrictedCarriers: true,
			carriersIds: [],
			usedCarriersIds: [],
		});
		// lists a carrier, but has no restricted carriers
		const unrestricted = await storeWithLogin({
			hasRestrictedCarriers: false,
			usedCarriersIds: [listed.id],
		});
		const before = [
			await savedCarrier(unlisted.id),
			await savedCarrier(listed.id),
		];

		for (const store of [restricted, unrestricted]) {
			expect(await bothWrites(unlisted.id, store.token)).toEqual(
				refused(unlisted.id),
			);
		}
		expect(await bothWrites(listed.id, unrestricted.token)).toEqual(
			refused(listed.id),
		);

		expect([
			await savedCarrier(unlisted.id),
			await savedCarrier(listed.id),
		]).toEqual(before);
	});

	it('lets store A edit its own carriers (registered by its login and assigned in carriersIds); updateCarrierStatus answers the carrier', async () => {
		const assigned = await createCarrier();
		const A = await storeWithLogin({
			hasRestrictedCarriers: true,
			carriersIds: [assigned.id],
		});
		// the merchant app's "add a new carrier" registers it with the
		// store's login (its owner) and lists it in usedCarriersIds
		const added = await createCarrier(undefined, A.token);
		await mongo
			.db(DB_NAME)
			.collection('warehouses')
			.updateOne(
				{ _id: new ObjectId(A.warehouseId) },
				{ $set: { usedCarriersIds: [added.id] } },
			);

		expect(
			await gqlOutcome(
				mutations.updateCarrier,
				{ id: added.id, updateInput: { firstName: 'Carlo' } },
				A.token,
			),
		).toBe('done');
		expect(
			await gql(
				mutations.updateCarrierStatus,
				{ id: added.id, status: 'Blocked' },
				A.token,
			),
		).toMatchObject({
			data: { updateCarrierStatus: { id: added.id, status: BLOCKED } },
		});
		expect(
			await gql(
				mutations.updateCarrierStatus,
				{ id: assigned.id, status: 'Online' },
				A.token,
			),
		).toMatchObject({
			data: {
				updateCarrierStatus: { id: assigned.id, status: ONLINE },
			},
		});

		expect(await savedCarrier(added.id)).toMatchObject({
			firstName: 'Carlo',
			status: BLOCKED,
		});
		expect((await savedCarrier(assigned.id)).status).toBe(ONLINE);
	});

	it('fails updateCarrierStatus on a removed carrier, for the store and for an admin', async () => {
		const carrier = await createCarrier();
		const A = await storeWithLogin({
			hasRestrictedCarriers: true,
			usedCarriersIds: [carrier.id],
		});
		const adminToken = await defaultAdminToken();
		const stored = () =>
			mongo
				.db(DB_NAME)
				.collection('carriers')
				.findOne({ _id: new ObjectId(carrier.id) });

		// removeCarrier deletes the record
		expect(
			await gqlOutcome(
				mutations.removeCarrier,
				{ id: carrier.id },
				adminToken,
			),
		).toBe('done');
		expect(await stored()).toBeNull();

		expect(
			await gqlOutcome(
				mutations.updateCarrierStatus,
				{ id: carrier.id, status: 'Online' },
				A.token,
			),
		).toBe(
			`Not allowed: carrier ${carrier.id} is not this store's carrier`,
		);

		// an admin may change every carrier, but not a removed one: the error
		// reaches the caller instead of an answer of null
		const res = await gql(
			mutations.updateCarrierStatus,
			{ id: carrier.id, status: 'Online' },
			adminToken,
		);
		expect(res.data?.updateCarrierStatus ?? null).toBeNull();
		expect(res.errors?.[0]?.message).toEqual(expect.any(String));

		expect(await stored()).toBeNull();
	});

	it("lets an admin change store A's carrier with both mutations", async () => {
		const carrier = await createCarrier();
		await storeWithLogin({
			hasRestrictedCarriers: true,
			usedCarriersIds: [carrier.id],
		});
		const adminToken = await defaultAdminToken();

		expect(
			await gqlOutcome(
				mutations.updateCarrier,
				{ id: carrier.id, updateInput: { firstName: 'Carla' } },
				adminToken,
			),
		).toBe('done');
		expect(
			await gql(
				mutations.updateCarrierStatus,
				{ id: carrier.id, status: 'Blocked' },
				adminToken,
			),
		).toMatchObject({
			data: { updateCarrierStatus: { id: carrier.id, status: BLOCKED } },
		});

		expect(await savedCarrier(carrier.id)).toMatchObject({
			firstName: 'Carla',
			status: BLOCKED,
		});
	});

	it("refuses store B's removeCarrier and removeCarriersByIds on store A's carrier, and on a carrier both stores list; the records stay the same", async () => {
		const carrierOfA = await createCarrier();
		const carrierOfB = await createCarrier();
		const shared = await createCarrier();
		await storeWithLogin({
			hasRestrictedCarriers: true,
			carriersIds: [carrierOfA.id, shared.id],
		});
		const B = await storeWithLogin({
			hasRestrictedCarriers: true,
			carriersIds: [carrierOfB.id, shared.id],
		});
		const ids = [carrierOfA.id, carrierOfB.id, shared.id];
		const stored = () => Promise.all(ids.map(storedCarrier));
		const before = await stored();
		const refusal = (carrierId: string) =>
			`Not allowed: carrier ${carrierId} is not this store's carrier`;

		for (const victim of [carrierOfA, shared]) {
			expect(
				await gqlOutcome(
					mutations.removeCarrier,
					{ id: victim.id },
					B.token,
				),
			).toBe(refusal(victim.id));
			expect(
				await gqlOutcome(
					mutations.removeCarriersByIds,
					{ ids: [victim.id] },
					B.token,
				),
			).toBe(refusal(victim.id));
			// B's own carrier in the same list is not removed either
			expect(
				await gqlOutcome(
					mutations.removeCarriersByIds,
					{ ids: [carrierOfB.id, victim.id] },
					B.token,
				),
			).toBe(refusal(victim.id));
		}

		expect(await stored()).toEqual(before);
		expect(before.map((c) => c?.isDeleted)).toEqual([false, false, false]);
		// store A's carrier still logs in
		expect(await carrierLogin(carrierOfA.username)).toEqual(
			expect.any(String),
		);
	});

	it('lets store A remove its own carriers, and an admin any carrier of the tenant', async () => {
		const markedByA = await createCarrier();
		const A = await storeWithLogin({
			hasRestrictedCarriers: true,
			carriersIds: [markedByA.id],
		});
		// registered by store A's login: its owner
		const removedByA = await createCarrier(undefined, A.token);
		const removedByAdmin = await createCarrier();
		const markedByAdmin = await createCarrier();
		await storeWithLogin({
			hasRestrictedCarriers: true,
			usedCarriersIds: [removedByAdmin.id, markedByAdmin.id],
		});
		const adminToken = await defaultAdminToken();

		expect(
			await gqlOutcome(
				mutations.removeCarrier,
				{ id: removedByA.id },
				A.token,
			),
		).toBe('done');
		expect(
			await gqlOutcome(
				mutations.removeCarriersByIds,
				{ ids: [markedByA.id] },
				A.token,
			),
		).toBe('done');
		expect(
			await gqlOutcome(
				mutations.removeCarrier,
				{ id: removedByAdmin.id },
				adminToken,
			),
		).toBe('done');
		// as the admin app does; an id no carrier has is skipped
		expect(
			await gqlOutcome(
				mutations.removeCarriersByIds,
				{ ids: [markedByAdmin.id, new ObjectId().toHexString()] },
				adminToken,
			),
		).toBe('done');

		// removeCarrier deletes the record, removeCarriersByIds marks it deleted
		expect(await storedCarrier(removedByA.id)).toBeNull();
		expect(await storedCarrier(removedByAdmin.id)).toBeNull();
		expect(await storedCarrier(markedByA.id)).toMatchObject({
			isDeleted: true,
		});
		expect(await storedCarrier(markedByAdmin.id)).toMatchObject({
			isDeleted: true,
		});
	});
});
