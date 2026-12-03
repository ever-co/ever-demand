import { MongoClient, ObjectId } from 'mongodb';
import {
	addProductToWarehouse,
	ANONYMOUS,
	createCarrier,
	createProduct,
	createWarehouse,
	defaultAdminToken,
	geoLocation,
	gqlData,
	PyroClient,
	unique,
} from './helpers';
import { DB_NAME, MONGO_URL } from './server';

/**
 * An admin blocks a carrier (status Blocked: banned from work) or sets it
 * inactive (isActive false: fired). Its login keeps working: carrierLogin
 * refuses a deleted carrier only, and a token is checked against the
 * carrier's isDeleted only. carrier-orders.selectedForDelivery never read
 * the carrier's status or activity, so the banned carrier's app kept taking
 * customers' orders, and saw their addresses (T-3013).
 *
 * Now a carrier login of a Blocked or inactive carrier takes no new orders.
 * Admins (and the server's own calls) still give it orders, and the orders it
 * already has stay its own to finish.
 *
 * The calls go through the socket.io routers the apps use, with the
 * carrier's login or the admin's; the database is the judge.
 */
describe('a blocked or inactive carrier takes no new orders with its own login', () => {
	/** CarrierStatus.Offline / Blocked */
	const OFFLINE = 1;
	const BLOCKED = 2;
	/** OrderCarrierStatus.NoCarrier / CarrierSelectedOrder / CarrierPickedUpOrder */
	const NO_CARRIER = 0;
	const CARRIER_SELECTED_ORDER = 1;
	const CARRIER_PICKED_UP_ORDER = 2;
	/** OrderWarehouseStatus.PackagingFinished */
	const PACKAGING_FINISHED = 6;
	/** DeliveryType.Delivery */
	const DELIVERY = 0;

	let mongo: MongoClient;
	let shop: PyroClient;
	let admin: PyroClient;
	let customerId: string;
	let productId: string;
	let storeId: string;
	/** a store where carriers compete for orders (carrierCompetition) */
	let competitionStoreId: string;

	/** A carrier login of `username` (the carrier app). */
	async function login(username: string): Promise<string> {
		const { carrierLogin } = await gqlData<{
			carrierLogin: { token: string } | null;
		}>(
			`mutation Login($username: String!) {
				carrierLogin(username: $username, password: "carrier-password") { token }
			}`,
			{ username },
			ANONYMOUS,
		);

		if (!carrierLogin?.token) {
			throw new Error(`carrier ${username} could not log in`);
		}

		return carrierLogin.token;
	}

	/** A new carrier and its login token. */
	async function carrierWithLogin() {
		const carrier = await createCarrier();

		return {
			carrierId: carrier.id,
			username: carrier.username,
			token: await login(carrier.username),
		};
	}

	/** A customer's packed delivery order of an open store, without a carrier. */
	async function packedOrder(warehouseId = storeId): Promise<string> {
		const order = await shop.call<{ _id: string }>(
			'warehouse-orders',
			'create',
			{
				warehouseId,
				userId: customerId,
				products: [{ productId, count: 1 }],
				orderType: DELIVERY,
			},
		);

		await admin.call(
			'order',
			'updateWarehouseStatus',
			order._id,
			PACKAGING_FINISHED,
		);

		return order._id;
	}

	/** What a carrier's take could change on an order, from the database. */
	async function savedOrder(orderId: string) {
		const order = await mongo
			.db(DB_NAME)
			.collection('orders')
			.findOne({ _id: new ObjectId(orderId) });

		return {
			carrier: order!.carrier == null ? null : String(order!.carrier),
			carrierStatus: order!.carrierStatus,
			warehouseStatus: order!.warehouseStatus,
			isPaid: order!.isPaid,
			isCancelled: order!.isCancelled,
		};
	}

	/** The carrier's status and activity, from the database. */
	async function savedCarrier(carrierId: string) {
		const carrier = await mongo
			.db(DB_NAME)
			.collection('carriers')
			.findOne({ _id: new ObjectId(carrierId) });

		return { status: carrier!.status, isActive: carrier!.isActive };
	}

	/** The error message of a call, or `done` when it succeeded. */
	const outcome = (call: Promise<unknown>) =>
		call.then(
			() => 'done',
			(err: Error) => err.message,
		);

	/** carrier-orders.selectedForDelivery of `carrierId` with `client`'s login. */
	const take = (client: PyroClient, carrierId: string, orderId: string) =>
		outcome(
			client.call('carrier-orders', 'selectedForDelivery', carrierId, [
				orderId,
			]),
		);

	const refused = (carrierId: string) =>
		`Not allowed: carrier ${carrierId} is blocked or inactive, so it takes no new orders`;

	/** A packed delivery order nobody took: what the refused takes leave. */
	const untaken = {
		carrier: null,
		carrierStatus: NO_CARRIER,
		warehouseStatus: PACKAGING_FINISHED,
		isPaid: false,
		isCancelled: false,
	};

	beforeAll(async () => {
		mongo = await MongoClient.connect(MONGO_URL);
		// order calls need a login (T-3089): the fixtures are made by an admin,
		// which may order for any customer
		shop = new PyroClient({ token: await defaultAdminToken() });
		admin = new PyroClient({ token: await defaultAdminToken() });

		const product = await createProduct();
		productId = product.id;

		const store = await createWarehouse();
		await addProductToWarehouse(store.id, productId, 50, 1200);
		storeId = store.id;

		const competitionStore = await createWarehouse(undefined, {
			carrierCompetition: true,
		});
		await addProductToWarehouse(competitionStore.id, productId, 50, 1200);
		competitionStoreId = competitionStore.id;

		const customer = await shop.call<{ _id: string }>(
			'user-auth',
			'register',
			{
				user: {
					email: `blocked_take_${unique()}@example.com`,
					firstName: 'Blocked',
					lastName: 'Take',
					apartment: '1',
					geoLocation: geoLocation(),
				},
				password: 'blocked-take-password',
			},
		);
		customerId = customer._id;
	});

	afterAll(async () => {
		shop?.close();
		admin?.close();
		await mongo?.close();
	});

	it("refuses a Blocked carrier A's login a packed delivery order, with A's old token and a new one, and the order keeps no carrier", async () => {
		const A = await carrierWithLogin();
		const oldApp = new PyroClient({ token: A.token });
		let newApp: PyroClient | undefined;

		try {
			const order = await packedOrder();

			await admin.call('carrier', 'updateStatus', A.carrierId, BLOCKED);
			expect(await savedCarrier(A.carrierId)).toEqual({
				status: BLOCKED,
				isActive: true,
			});

			// carrierLogin still answers a blocked carrier (not this task)
			newApp = new PyroClient({ token: await login(A.username) });

			expect({
				oldToken: await take(oldApp, A.carrierId, order),
				newToken: await take(newApp, A.carrierId, order),
				saved: await savedOrder(order),
			}).toEqual({
				oldToken: refused(A.carrierId),
				newToken: refused(A.carrierId),
				saved: untaken,
			});
		} finally {
			oldApp.close();
			newApp?.close();
		}
	});

	it("refuses an inactive carrier A's login a packed delivery order, and the order keeps no carrier", async () => {
		const A = await carrierWithLogin();
		const carrierApp = new PyroClient({ token: A.token });

		try {
			const order = await packedOrder();

			await admin.call('carrier', 'updateActivity', A.carrierId, false);
			expect(await savedCarrier(A.carrierId)).toEqual({
				// new carriers start Offline: not Blocked
				status: OFFLINE,
				isActive: false,
			});

			expect({
				take: await take(carrierApp, A.carrierId, order),
				saved: await savedOrder(order),
			}).toEqual({
				take: refused(A.carrierId),
				saved: untaken,
			});
		} finally {
			carrierApp.close();
		}
	});

	it('lets carrier A take the order again only once an admin both unblocked and reactivated A', async () => {
		const A = await carrierWithLogin();
		const carrierApp = new PyroClient({ token: A.token });

		try {
			const order = await packedOrder();

			await admin.call('carrier', 'updateStatus', A.carrierId, BLOCKED);
			await admin.call('carrier', 'updateActivity', A.carrierId, false);
			expect(await take(carrierApp, A.carrierId, order)).toBe(
				refused(A.carrierId),
			);

			// unblocked, still inactive
			await admin.call('carrier', 'updateStatus', A.carrierId, OFFLINE);
			expect(await take(carrierApp, A.carrierId, order)).toBe(
				refused(A.carrierId),
			);
			expect(await savedOrder(order)).toEqual(untaken);

			// reactivated too: an active Offline carrier takes orders
			await admin.call('carrier', 'updateActivity', A.carrierId, true);
			expect(await savedCarrier(A.carrierId)).toEqual({
				status: OFFLINE,
				isActive: true,
			});
			expect(await take(carrierApp, A.carrierId, order)).toBe('done');
			expect(await savedOrder(order)).toEqual({
				...untaken,
				carrier: A.carrierId,
				carrierStatus: CARRIER_SELECTED_ORDER,
			});
		} finally {
			carrierApp.close();
		}
	});

	it('still lets an admin give a Blocked and inactive carrier an order, and the carrier still moves an order it has forward', async () => {
		const A = await carrierWithLogin();
		const carrierApp = new PyroClient({ token: A.token });

		try {
			const held = await packedOrder();
			const assigned = await packedOrder();

			// A takes an order while it works
			expect(await take(carrierApp, A.carrierId, held)).toBe('done');

			await admin.call('carrier', 'updateStatus', A.carrierId, BLOCKED);
			await admin.call('carrier', 'updateActivity', A.carrierId, false);

			// the admin app still assigns A an order
			expect(await take(admin, A.carrierId, assigned)).toBe('done');
			expect(await savedOrder(assigned)).toMatchObject({
				carrier: A.carrierId,
				carrierStatus: CARRIER_SELECTED_ORDER,
			});

			// A's app still finishes what it has: "Got product"
			expect(
				await outcome(
					carrierApp.call(
						'carrier-orders',
						'updateStatus',
						A.carrierId,
						CARRIER_PICKED_UP_ORDER,
					),
				),
			).toBe('done');
			expect(await savedOrder(held)).toMatchObject({
				carrier: A.carrierId,
				carrierStatus: CARRIER_PICKED_UP_ORDER,
			});
		} finally {
			carrierApp.close();
		}
	});

	it('in a store where carriers compete, a Blocked carrier still picks up ("Got product") the order it selected, but takes no free order', async () => {
		const A = await carrierWithLogin();
		const carrierApp = new PyroClient({ token: A.token });

		try {
			const held = await packedOrder(competitionStoreId);
			const free = await packedOrder(competitionStoreId);

			// A selects an order while it works
			expect(await take(carrierApp, A.carrierId, held)).toBe('done');

			await admin.call('carrier', 'updateStatus', A.carrierId, BLOCKED);

			// "Got product" in a competition store calls selectedForDelivery
			// with carrierCompetition
			const gotProduct = (orderId: string) =>
				outcome(
					carrierApp.call(
						'carrier-orders',
						'selectedForDelivery',
						A.carrierId,
						[orderId],
						true,
					),
				);

			expect({
				free: await gotProduct(free),
				held: await gotProduct(held),
				savedFree: await savedOrder(free),
				savedHeld: await savedOrder(held),
			}).toEqual({
				free: refused(A.carrierId),
				held: 'done',
				savedFree: untaken,
				savedHeld: {
					...untaken,
					carrier: A.carrierId,
					carrierStatus: CARRIER_PICKED_UP_ORDER,
				},
			});
		} finally {
			carrierApp.close();
		}
	});
});
