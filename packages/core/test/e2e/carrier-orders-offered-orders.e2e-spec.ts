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
 * A carrier login (the carrier app) takes only the orders the app offers it
 * (geo-location-orders.getOrdersForWork): delivery orders a store has packed,
 * of an active store. carrier-orders.selectedForDelivery took any free order
 * of the tenant: just placed, takeaway, or of a store that closed. The
 * carrier then set it delivered, which also marks it paid (T-2995). Admins
 * still give a carrier any free order.
 *
 * The calls go through the socket.io routers the apps use, with the
 * carrier's login or the admin's; the database is the judge.
 */
describe('a carrier login takes only the orders offered to carriers', () => {
	/** OrderCarrierStatus.NoCarrier / CarrierSelectedOrder / DeliveryCompleted */
	const NO_CARRIER = 0;
	const CARRIER_SELECTED_ORDER = 1;
	const DELIVERY_COMPLETED = 5;
	/** OrderWarehouseStatus.NoStatus / PackagingFinished */
	const NO_STATUS = 0;
	const PACKAGING_FINISHED = 6;
	/** DeliveryType.Delivery / Takeaway */
	const DELIVERY = 0;
	const TAKEAWAY = 1;

	let mongo: MongoClient;
	let shop: PyroClient;
	let admin: PyroClient;
	let adminToken: string;
	let customerId: string;
	let productId: string;
	/** a store that is open */
	let openStoreId: string;
	/** a store that closed after it packed its order */
	let closedStoreId: string;
	/** the closed store's packed delivery order */
	let closedStoreOrder: string;

	/** A new carrier and its login token. */
	async function carrierWithLogin() {
		const carrier = await createCarrier();

		const { carrierLogin } = await gqlData<{
			carrierLogin: { token: string };
		}>(
			`mutation Login($username: String!) {
				carrierLogin(username: $username, password: "carrier-password") { token }
			}`,
			{ username: carrier.username },
			ANONYMOUS,
		);

		return { carrierId: carrier.id, token: carrierLogin.token };
	}

	/** A customer's order of one product at the store, without a carrier. */
	async function newOrder(
		warehouseId = openStoreId,
		orderType = DELIVERY,
	): Promise<string> {
		const order = await shop.call<{ _id: string }>(
			'warehouse-orders',
			'create',
			{
				warehouseId,
				userId: customerId,
				products: [{ productId, count: 1 }],
				orderType,
			},
		);

		return order._id;
	}

	/** The store packs the order (the admin, for the store). */
	async function pack(orderId: string): Promise<string> {
		await admin.call(
			'order',
			'updateWarehouseStatus',
			orderId,
			PACKAGING_FINISHED,
		);

		return orderId;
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
			orderType: order!.orderType,
			isPaid: order!.isPaid,
			isCancelled: order!.isCancelled,
		};
	}

	/** The error message of a call, or `done` when it succeeded. */
	const outcome = (call: Promise<unknown>) =>
		call.then(
			() => 'done',
			(err: Error) => err.message,
		);

	beforeAll(async () => {
		mongo = await MongoClient.connect(MONGO_URL);
		// order calls need a login (T-3089): the fixtures are made by an admin,
		// which may order for any customer
		adminToken = await defaultAdminToken();
		shop = new PyroClient({ token: adminToken });
		admin = new PyroClient({ token: adminToken });

		const product = await createProduct();
		productId = product.id;

		const openStore = await createWarehouse();
		const closedStore = await createWarehouse();
		await addProductToWarehouse(openStore.id, productId, 50, 1200);
		await addProductToWarehouse(closedStore.id, productId, 50, 1200);
		openStoreId = openStore.id;
		closedStoreId = closedStore.id;

		const customer = await shop.call<{ _id: string }>(
			'user-auth',
			'register',
			{
				user: {
					email: `offered_orders_${unique()}@example.com`,
					firstName: 'Offered',
					lastName: 'Orders',
					apartment: '1',
					geoLocation: geoLocation(),
				},
				password: 'offered-orders-password',
			},
		);
		customerId = customer._id;

		// the store packs an order, then closes
		closedStoreOrder = await pack(await newOrder(closedStoreId));
		await admin.call(
			'warehouse',
			'updateAvailability',
			closedStoreId,
			false,
			adminToken,
		);
	});

	afterAll(async () => {
		shop?.close();
		admin?.close();
		await mongo?.close();
	});

	it('refuses an unpacked order, a takeaway order and an order of a closed store, and the orders stay unchanged and unpaid', async () => {
		const A = await carrierWithLogin();
		const carrierApp = new PyroClient({ token: A.token });

		const notOffered = {
			'an unpacked delivery order': await newOrder(),
			'a packed takeaway order': await pack(
				await newOrder(openStoreId, TAKEAWAY),
			),
			'a packed delivery order of a closed store': closedStoreOrder,
		};

		try {
			const entries = Object.entries(notOffered);
			const before: Record<
				string,
				Awaited<ReturnType<typeof savedOrder>>
			> = {};
			const results: Record<string, string>[] = [];

			for (const [label, orderId] of entries) {
				before[label] = await savedOrder(orderId);

				// the probe: take the order, then set it delivered (and paid)
				results.push({
					order: label,
					take: await outcome(
						carrierApp.call(
							'carrier-orders',
							'selectedForDelivery',
							A.carrierId,
							[orderId],
						),
					),
					deliver: await outcome(
						carrierApp.call(
							'order',
							'updateCarrierStatus',
							orderId,
							DELIVERY_COMPLETED,
						),
					),
				});
			}

			expect(results).toEqual(
				entries.map(([label]) => ({
					order: label,
					take: 'Orders are no longer available',
					deliver: expect.stringMatching(
						/^Not allowed: order .* is not this carrier's order$/,
					),
				})),
			);

			for (const [label, orderId] of entries) {
				expect({
					order: label,
					...(await savedOrder(orderId)),
				}).toEqual({
					order: label,
					...before[label],
				});
				expect(before[label]).toMatchObject({
					carrier: null,
					carrierStatus: NO_CARRIER,
					isPaid: false,
					isCancelled: false,
				});
			}

			expect(
				await savedOrder(notOffered['an unpacked delivery order']),
			).toMatchObject({
				warehouseStatus: NO_STATUS,
				orderType: DELIVERY,
			});
			expect(
				await savedOrder(notOffered['a packed takeaway order']),
			).toMatchObject({
				warehouseStatus: PACKAGING_FINISHED,
				orderType: TAKEAWAY,
			});
			expect(await savedOrder(closedStoreOrder)).toMatchObject({
				warehouseStatus: PACKAGING_FINISHED,
				orderType: DELIVERY,
			});
		} finally {
			carrierApp.close();
		}
	});

	it('takes a packed delivery order of an open store', async () => {
		const A = await carrierWithLogin();
		const carrierApp = new PyroClient({ token: A.token });
		const order = await pack(await newOrder());

		try {
			const carrier = await carrierApp.call<{ _id: string }>(
				'carrier-orders',
				'selectedForDelivery',
				A.carrierId,
				[order],
			);
			expect(carrier._id).toBe(A.carrierId);

			expect(await savedOrder(order)).toEqual({
				carrier: A.carrierId,
				carrierStatus: CARRIER_SELECTED_ORDER,
				warehouseStatus: PACKAGING_FINISHED,
				orderType: DELIVERY,
				isPaid: false,
				isCancelled: false,
			});
		} finally {
			carrierApp.close();
		}
	});

	it('takes only the offered order of a mixed request', async () => {
		const A = await carrierWithLogin();
		const carrierApp = new PyroClient({ token: A.token });
		const packed = await pack(await newOrder());
		const unpacked = await newOrder();

		try {
			await carrierApp.call(
				'carrier-orders',
				'selectedForDelivery',
				A.carrierId,
				[packed, unpacked],
			);

			expect(await savedOrder(packed)).toMatchObject({
				carrier: A.carrierId,
				carrierStatus: CARRIER_SELECTED_ORDER,
			});
			expect(await savedOrder(unpacked)).toMatchObject({
				carrier: null,
				carrierStatus: NO_CARRIER,
				warehouseStatus: NO_STATUS,
			});
		} finally {
			carrierApp.close();
		}
	});

	it('lets an admin still give a carrier an unpacked order, a takeaway order and an order of a closed store', async () => {
		const A = await carrierWithLogin();
		const unpacked = await newOrder();
		const takeaway = await newOrder(openStoreId, TAKEAWAY);
		const closed = await newOrder(closedStoreId);

		await admin.call('carrier-orders', 'selectedForDelivery', A.carrierId, [
			unpacked,
			takeaway,
			closed,
		]);

		for (const order of [unpacked, takeaway, closed]) {
			expect(await savedOrder(order)).toMatchObject({
				carrier: A.carrierId,
				carrierStatus: CARRIER_SELECTED_ORDER,
				warehouseStatus: NO_STATUS,
				isPaid: false,
			});
		}
	});
});
