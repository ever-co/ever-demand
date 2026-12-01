import { MongoClient, ObjectId } from 'mongodb';
import {
	ANONYMOUS,
	createCarrier,
	createWarehouse,
	defaultAdminToken,
	geoLocation,
	gql,
	gqlData,
	PyroClient,
	unique,
} from './helpers';
import { DB_NAME, MONGO_URL } from './server';

/**
 * A store login (the merchant app) edits, re-passwords and removes its own
 * carriers only (WarehousesCarriersService.getOwnCarrier). A carrier used to
 * be a store's own as soon as the store listed it in its usedCarriersIds or
 * carriersIds and no other store did, and a store writes both lists itself
 * with warehouse.save. So any store login could claim a carrier an admin had
 * not assigned to anyone (the merchant app's "existing carriers" lists every
 * active carrier), then rename or block it, set its password (taking over its
 * login and orders) or delete it with removeCarrier (T-3025).
 *
 * A store's own carriers are now those an admin assigned to it (carriersIds)
 * and those its login registered (the carrier's ownerWarehouseId, set by the
 * server). usedCarriersIds still lists the carriers a store works with, and a
 * store login may drop carriers from its carriersIds but never add one.
 *
 * The calls go through the GraphQL API and the socket.io routers the apps use,
 * with each login; the database is the judge.
 */
describe('a store login and a carrier it only claimed', () => {
	const PASSWORD = 'carrier-password';

	let mongo: MongoClient;
	const clients: PyroClient[] = [];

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

	/** A socket.io client of the apps, closed after the suite. */
	function app(token: string): PyroClient {
		const client = new PyroClient({ token });
		clients.push(client);
		return client;
	}

	/** A new store, its login token and its merchant app. */
	async function storeWithLogin(overrides: Record<string, unknown> = {}) {
		const warehouse = await createWarehouse(undefined, {
			hasRestrictedCarriers: true,
			...overrides,
		});
		const { warehouseLogin } = await gqlData<{
			warehouseLogin: { token: string };
		}>(
			`mutation Login($username: String!) {
				warehouseLogin(username: $username, password: "store-password") { token }
			}`,
			{ username: warehouse.username },
			ANONYMOUS,
		);

		return {
			warehouseId: warehouse.id,
			token: warehouseLogin.token,
			merchantApp: app(warehouseLogin.token),
		};
	}

	/** Logs a carrier in; the token, or null when the login is refused. */
	async function carrierLogin(
		username: string,
		password = PASSWORD,
	): Promise<string | null> {
		const { carrierLogin } = await gqlData<{
			carrierLogin: { token: string } | null;
		}>(
			`mutation Login($username: String!, $password: String!) {
				carrierLogin(username: $username, password: $password) { token }
			}`,
			{ username, password },
			ANONYMOUS,
		);

		return carrierLogin?.token ?? null;
	}

	/** The whole carrier record (with its hash); null once it is deleted. */
	const storedCarrier = (carrierId: string) =>
		mongo
			.db(DB_NAME)
			.collection('carriers')
			.findOne({ _id: new ObjectId(carrierId) });

	/** The carriers a store lists, from the database. */
	async function storedStoreCarriers(warehouseId: string) {
		const store = await mongo
			.db(DB_NAME)
			.collection('warehouses')
			.findOne({ _id: new ObjectId(warehouseId) });

		return {
			carriersIds: store!.carriersIds,
			usedCarriersIds: store!.usedCarriersIds,
		};
	}

	/** `done`, or the error message of the call. */
	const outcome = (call: Promise<unknown>) =>
		call.then(
			() => 'done',
			(err: Error) => err.message,
		);

	const gqlOutcome = async (
		query: string,
		variables: Record<string, unknown>,
		token: string,
	) => {
		const res = await gql(query, variables, token);

		return res.errors?.[0]?.message ?? 'done';
	};

	/**
	 * The merchant app's store save (its carriers page): reads the store and
	 * writes back `change(store)` with `token`.
	 */
	async function saveStore(
		client: PyroClient,
		warehouseId: string,
		token: string,
		change: (store: Record<string, any>) => Record<string, any>,
	) {
		const store = await client.observe<Record<string, any>>(
			'warehouse',
			'get',
			warehouseId,
			true,
		);
		const copy = await store.next();
		store.unsubscribe();

		return outcome(client.call('warehouse', 'save', change(copy), token));
	}

	/**
	 * Every carrier write of the merchant app on `carrierId`, in this order;
	 * removeCarrier, which deletes the record, last.
	 */
	async function everyWrite(
		store: { token: string; merchantApp: PyroClient },
		carrierId: string,
		newPassword: string,
	) {
		return {
			updateCarrier: await gqlOutcome(
				mutations.updateCarrier,
				{
					id: carrierId,
					updateInput: { firstName: 'Mallory', isActive: true },
				},
				store.token,
			),
			updateCarrierStatus: await gqlOutcome(
				mutations.updateCarrierStatus,
				{ id: carrierId, status: 'Offline' },
				store.token,
			),
			updatePassword: await outcome(
				store.merchantApp.call(
					'warehouse-carriers',
					'updatePassword',
					carrierId,
					newPassword,
					store.token,
				),
			),
			removeCarriersByIds: await gqlOutcome(
				mutations.removeCarriersByIds,
				{ ids: [carrierId] },
				store.token,
			),
			removeCarrier: await gqlOutcome(
				mutations.removeCarrier,
				{ id: carrierId },
				store.token,
			),
		};
	}

	const refusedEverywhere = (carrierId: string) => {
		const refusal = `Not allowed: carrier ${carrierId} is not this store's carrier`;

		return {
			updateCarrier: refusal,
			updateCarrierStatus: refusal,
			updatePassword: 'Not authorized to update the carrier password',
			removeCarriersByIds: refusal,
			removeCarrier: refusal,
		};
	};

	const notAllowedToAdd =
		/^Not allowed: a store login can not add carriers to its carriersIds/;

	beforeAll(async () => {
		mongo = await MongoClient.connect(MONGO_URL);
	});

	afterAll(async () => {
		for (const client of clients) {
			client.close();
		}
		await mongo?.close();
	});

	it('refuses removeCarrier of a store login on a carrier it claimed through usedCarriersIds: the record is not deleted', async () => {
		// registered by an admin and assigned to no store
		const carrier = await createCarrier();
		const S = await storeWithLogin();

		// the claim: the merchant app's "existing carriers" save
		expect(
			await saveStore(S.merchantApp, S.warehouseId, S.token, (store) => ({
				...store,
				usedCarriersIds: [carrier.id],
			})),
		).toBe('done');

		expect(
			await gqlOutcome(
				mutations.removeCarrier,
				{ id: carrier.id },
				S.token,
			),
		).toBe(
			`Not allowed: carrier ${carrier.id} is not this store's carrier`,
		);

		expect(await storedCarrier(carrier.id)).toMatchObject({
			isDeleted: false,
		});
		expect(await carrierLogin(carrier.username)).toEqual(
			expect.any(String),
		);
	});

	it('refuses every carrier write of a store login on a carrier it claimed through usedCarriersIds, and the carrier stays the same', async () => {
		// registered by an admin and assigned to no store
		const carrier = await createCarrier();
		const S = await storeWithLogin();

		// the merchant app's "existing carriers" still adds it to the
		// carriers the store works with
		expect(
			await saveStore(S.merchantApp, S.warehouseId, S.token, (store) => ({
				...store,
				usedCarriersIds: [...store.usedCarriersIds, carrier.id],
			})),
		).toBe('done');
		expect(await storedStoreCarriers(S.warehouseId)).toEqual({
			carriersIds: [],
			usedCarriersIds: [carrier.id],
		});

		const before = await storedCarrier(carrier.id);

		expect(await everyWrite(S, carrier.id, 'mallory-password')).toEqual(
			refusedEverywhere(carrier.id),
		);

		// not deleted, not renamed, not re-passworded
		expect(await storedCarrier(carrier.id)).toEqual(before);
		expect(before).toMatchObject({ firstName: 'Carl', isDeleted: false });
		expect(await carrierLogin(carrier.username)).toEqual(
			expect.any(String),
		);
		expect(
			await carrierLogin(carrier.username, 'mallory-password'),
		).toBeNull();
	});

	it('refuses a carrier another store registered once that store no longer lists it, and the carrier stays the same', async () => {
		const T = await storeWithLogin();
		const S = await storeWithLogin();
		const carrier = await createCarrier(undefined, T.token);

		// store T never listed it (or dropped it); store S claims it
		expect(
			await saveStore(S.merchantApp, S.warehouseId, S.token, (store) => ({
				...store,
				usedCarriersIds: [carrier.id],
			})),
		).toBe('done');

		const before = await storedCarrier(carrier.id);

		expect(await everyWrite(S, carrier.id, 'mallory-password')).toEqual(
			refusedEverywhere(carrier.id),
		);
		expect(await storedCarrier(carrier.id)).toEqual(before);
	});

	it('refuses a store login that adds a carrier to its carriersIds, also by a dotted path, and the carrier stays out of its reach', async () => {
		const assigned = await createCarrier();
		const carrier = await createCarrier();
		const S = await storeWithLogin({ carriersIds: [assigned.id] });
		const before = await storedCarrier(carrier.id);

		expect(
			await saveStore(S.merchantApp, S.warehouseId, S.token, (store) => ({
				...store,
				carriersIds: [...store.carriersIds, carrier.id],
			})),
		).toMatch(notAllowedToAdd);
		expect(
			await saveStore(
				S.merchantApp,
				S.warehouseId,
				S.token,
				({ carriersIds, ...store }) => ({
					...store,
					'carriersIds.1': carrier.id,
				}),
			),
		).toMatch(notAllowedToAdd);
		expect(await storedStoreCarriers(S.warehouseId)).toEqual({
			carriersIds: [assigned.id],
			usedCarriersIds: [],
		});

		expect(await everyWrite(S, carrier.id, 'mallory-password')).toEqual(
			refusedEverywhere(carrier.id),
		);
		expect(await storedCarrier(carrier.id)).toEqual(before);
	});

	it('lets a store login write the carriers it registered and those an admin assigned to it, and drop them from its lists', async () => {
		const otherStore = await storeWithLogin();
		const assigned = await createCarrier();
		const S = await storeWithLogin({ carriersIds: [assigned.id] });

		// the merchant app's "add a new carrier": registered over socket.io
		// by the store's login, then listed in usedCarriersIds. An owner sent
		// with it is not taken: the server sets it.
		const registered = await S.merchantApp.call<{ _id: string }>(
			'carrier',
			'register',
			{
				carrier: {
					firstName: 'Nora',
					lastName: 'New',
					username: `new_carrier_${unique()}`,
					phone: '+359000002',
					logo: 'https://example.com/carrier.png',
					geoLocation: geoLocation(),
					isSharedCarrier: false,
					ownerWarehouseId: otherStore.warehouseId,
				},
				password: PASSWORD,
			},
		);
		expect(
			await saveStore(S.merchantApp, S.warehouseId, S.token, (store) => ({
				...store,
				usedCarriersIds: [...store.usedCarriersIds, registered._id],
			})),
		).toBe('done');
		// a store login's GraphQL registerCarrier owns its carrier too
		const registeredOverGraphql = await createCarrier(undefined, S.token);

		expect((await storedCarrier(registered._id))?.ownerWarehouseId).toBe(
			S.warehouseId,
		);
		expect(
			(await storedCarrier(registeredOverGraphql.id))?.ownerWarehouseId,
		).toBe(S.warehouseId);
		expect((await storedCarrier(assigned.id))?.ownerWarehouseId).toBe(
			undefined,
		);

		for (const carrierId of [
			registered._id,
			registeredOverGraphql.id,
			assigned.id,
		]) {
			const before = await storedCarrier(carrierId);

			expect(await everyWrite(S, carrierId, 'new-password')).toEqual({
				updateCarrier: 'done',
				updateCarrierStatus: 'done',
				updatePassword: 'done',
				// marks it deleted
				removeCarriersByIds: 'done',
				// then refused: it is removed
				removeCarrier: `Not allowed: carrier ${carrierId} is not this store's carrier`,
			});
			expect(await storedCarrier(carrierId)).toMatchObject({
				firstName: 'Mallory',
				isDeleted: true,
			});
			expect((await storedCarrier(carrierId))!.hash).not.toBe(
				before!.hash,
			);
		}

		// the merchant app's "delete carrier" drops it from both lists
		expect(
			await saveStore(S.merchantApp, S.warehouseId, S.token, (store) => ({
				...store,
				carriersIds: [],
				usedCarriersIds: [],
			})),
		).toBe('done');
		expect(await storedStoreCarriers(S.warehouseId)).toEqual({
			carriersIds: [],
			usedCarriersIds: [],
		});
	});

	it('lets a store login remove a carrier it registered with removeCarrier', async () => {
		const S = await storeWithLogin();
		const carrier = await createCarrier(undefined, S.token);

		expect(
			await gqlOutcome(
				mutations.removeCarrier,
				{ id: carrier.id },
				S.token,
			),
		).toBe('done');
		expect(await storedCarrier(carrier.id)).toBeNull();
	});

	it("registers an admin's carrier without an owner, and lets an admin add any carrier to a store's carriersIds", async () => {
		const adminToken = await defaultAdminToken();
		const adminApp = app(adminToken);
		const S = await storeWithLogin();

		const carrier = await adminApp.call<{ _id: string }>(
			'carrier',
			'register',
			{
				carrier: {
					firstName: 'Ada',
					lastName: 'Admin',
					username: `admin_carrier_${unique()}`,
					phone: '+359000003',
					logo: 'https://example.com/carrier.png',
					geoLocation: geoLocation(),
					isSharedCarrier: false,
					ownerWarehouseId: S.warehouseId,
				},
				password: PASSWORD,
			},
		);
		expect((await storedCarrier(carrier._id))?.ownerWarehouseId).toBe(
			undefined,
		);
		expect(await everyWrite(S, carrier._id, 'mallory-password')).toEqual(
			refusedEverywhere(carrier._id),
		);

		// the admin assigns it (the admin app's store save)
		expect(
			await saveStore(adminApp, S.warehouseId, adminToken, (store) => ({
				...store,
				carriersIds: [carrier._id],
			})),
		).toBe('done');
		expect(await storedStoreCarriers(S.warehouseId)).toEqual({
			carriersIds: [carrier._id],
			usedCarriersIds: [],
		});
		expect(
			await gqlOutcome(
				mutations.updateCarrier,
				{ id: carrier._id, updateInput: { firstName: 'Assigned' } },
				S.token,
			),
		).toBe('done');
	});
});
