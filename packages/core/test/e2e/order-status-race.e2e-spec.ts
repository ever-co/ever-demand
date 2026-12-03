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
 * Status changes of one order that come at once: a carrier app retry, a
 * double tap, or the carrier and an admin. order.updateCarrierStatus and
 * order.updateWarehouseStatus checked the transition against the status they
 * read, but their write matched any status. A second call that read the same
 * status wrote over the final status the first one wrote (an order delivered
 * and paid became IssuesDuringDelivery, still paid), and a second
 * DeliveryCompleted counted the delivery again (T-2997).
 *
 * The calls go at once through the socket.io router the apps use, with the
 * carrier's or the store's login and the admin's; the database is the judge.
 * Several orders race at once, so develop loses at least one of the races.
 */
describe('order status changes that come at once', () => {
	/** OrderCarrierStatus.CarrierArrivedToCustomer / DeliveryCompleted / IssuesDuringDelivery */
	const CARRIER_ARRIVED_TO_CUSTOMER = 4;
	const DELIVERY_COMPLETED = 5;
	const ISSUES_DURING_DELIVERY = 204;
	/** OrderWarehouseStatus.PackagingFinished / GivenToCustomer / PackagingFailed */
	const PACKAGING_FINISHED = 6;
	const GIVEN_TO_CUSTOMER = 8;
	const PACKAGING_FAILED = 201;
	/** orders that race at once in each test */
	const ORDERS = 5;

	let mongo: MongoClient;
	let shop: PyroClient;
	let admin: PyroClient;
	let customerId: string;
	let warehouseId: string;
	let warehouseUsername: string;
	let productId: string;

	/** A customer's order of one product at the store, without a carrier. */
	async function newOrder(): Promise<string> {
		const order = await shop.call<{ _id: string }>(
			'warehouse-orders',
			'create',
			{
				warehouseId,
				userId: customerId,
				products: [{ productId, count: 1 }],
			},
		);

		return order._id;
	}

	/** `ORDERS` new orders, packed by the store. */
	async function packedOrders(): Promise<string[]> {
		const orders: string[] = [];

		for (let i = 0; i < ORDERS; i++) {
			const order = await newOrder();
			await admin.call(
				'order',
				'updateWarehouseStatus',
				order,
				PACKAGING_FINISHED,
			);
			orders.push(order);
		}

		return orders;
	}

	/** What the status writes change on an order, from the database. */
	async function savedOrder(orderId: string) {
		const order = await mongo
			.db(DB_NAME)
			.collection('orders')
			.findOne({ _id: new ObjectId(orderId) });

		return {
			carrierStatus: order!.carrierStatus,
			warehouseStatus: order!.warehouseStatus,
			isPaid: order!.isPaid,
		};
	}

	/** The delivery count of a carrier, from the database. */
	async function savedDeliveries(carrierId: string): Promise<number> {
		const carrier = await mongo
			.db(DB_NAME)
			.collection('carriers')
			.findOne({ _id: new ObjectId(carrierId) });

		return carrier!.numberOfDeliveries;
	}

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

	/** The login token of the store. */
	async function storeLogin(): Promise<string> {
		const { warehouseLogin } = await gqlData<{
			warehouseLogin: { token: string };
		}>(
			`mutation Login($username: String!) {
				warehouseLogin(username: $username, password: "store-password") { token }
			}`,
			{ username: warehouseUsername },
			ANONYMOUS,
		);

		return warehouseLogin.token;
	}

	/** `ORDERS` packed orders the carrier took and arrived at the customer with. */
	async function arrivedOrders(carrierId: string): Promise<string[]> {
		const orders = await packedOrders();

		await admin.call(
			'carrier-orders',
			'selectedForDelivery',
			carrierId,
			orders,
		);

		for (const order of orders) {
			await admin.call(
				'order',
				'updateCarrierStatus',
				order,
				CARRIER_ARRIVED_TO_CUSTOMER,
			);
		}

		return orders;
	}

	/** The status the call returned, or its error message. */
	const outcome = (
		call: Promise<{ [status: string]: number }>,
		key: string,
	) =>
		call.then(
			(order) => order[key],
			(err: Error) => err.message,
		);

	beforeAll(async () => {
		mongo = await MongoClient.connect(MONGO_URL);
		// order calls need a login (T-3089): the fixtures are made by an admin,
		// which may order for any customer
		shop = new PyroClient({ token: await defaultAdminToken() });
		admin = new PyroClient({ token: await defaultAdminToken() });

		const warehouse = await createWarehouse();
		const product = await createProduct();
		await addProductToWarehouse(warehouse.id, product.id, 100, 1200);
		warehouseId = warehouse.id;
		warehouseUsername = warehouse.username;
		productId = product.id;

		const customer = await shop.call<{ _id: string }>(
			'user-auth',
			'register',
			{
				user: {
					email: `status_race_${unique()}@example.com`,
					firstName: 'Status',
					lastName: 'Race',
					apartment: '1',
					geoLocation: geoLocation(),
				},
				password: 'status-race-password',
			},
		);
		customerId = customer._id;
	});

	afterAll(async () => {
		shop?.close();
		admin?.close();
		await mongo?.close();
	});

	it('counts one delivery when the carrier app and an admin deliver an order several times at once', async () => {
		const { carrierId, token } = await carrierWithLogin();
		const app = new PyroClient({ token });

		try {
			const orders = await arrivedOrders(carrierId);
			const deliveriesBefore = await savedDeliveries(carrierId);

			// three taps in the carrier app and three admin calls per order
			const calls = orders.flatMap((order) =>
				[app, admin, app, admin, app, admin].map((client) =>
					outcome(
						client.call(
							'order',
							'updateCarrierStatus',
							order,
							DELIVERY_COMPLETED,
						),
						'carrierStatus',
					),
				),
			);

			// every call returns the delivered order
			expect(await Promise.all(calls)).toEqual(
				calls.map(() => DELIVERY_COMPLETED),
			);

			expect(await savedDeliveries(carrierId)).toBe(
				deliveriesBefore + ORDERS,
			);

			for (const order of orders) {
				expect(await savedOrder(order)).toMatchObject({
					carrierStatus: DELIVERY_COMPLETED,
					isPaid: true,
				});
			}
		} finally {
			app.close();
		}
	});

	it('does not overwrite a delivery with an issue reported at the same time', async () => {
		const { carrierId, token } = await carrierWithLogin();
		// the carrier app on two phones (or a retry on a new connection)
		const phones = [new PyroClient({ token }), new PyroClient({ token })];

		try {
			const orders = await arrivedOrders(carrierId);
			const deliveriesBefore = await savedDeliveries(carrierId);

			// one phone delivers each order while the other reports an issue
			const results = await Promise.all(
				orders.map((order) =>
					Promise.all(
						[DELIVERY_COMPLETED, ISSUES_DURING_DELIVERY].map(
							(status, i) =>
								outcome(
									phones[i].call(
										'order',
										'updateCarrierStatus',
										order,
										status,
									),
									'carrierStatus',
								),
						),
					),
				),
			);

			let delivered = 0;

			for (const [i, order] of orders.entries()) {
				const [delivery, issue] = results[i];
				const saved = await savedOrder(order);

				// an issue may come before the delivery (the delivery then
				// follows it), or be refused: never after it
				if (delivery === DELIVERY_COMPLETED) {
					delivered++;
					expect(saved).toMatchObject({
						carrierStatus: DELIVERY_COMPLETED,
						isPaid: true,
					});
				} else {
					expect(delivery).toMatch(
						/changed its carrier status meanwhile/,
					);
					expect(issue).toBe(ISSUES_DURING_DELIVERY);
					expect(saved).toMatchObject({
						carrierStatus: ISSUES_DURING_DELIVERY,
						isPaid: false,
					});
				}

				if (issue !== ISSUES_DURING_DELIVERY) {
					expect(issue).toMatch(
						/changed its carrier status meanwhile|is not allowed/,
					);
				}
			}

			expect(await savedDeliveries(carrierId)).toBe(
				deliveriesBefore + delivered,
			);
		} finally {
			phones.forEach((phone) => phone.close());
		}
	});

	it('does not overwrite an order given to the customer with a failure reported at the same time', async () => {
		const token = await storeLogin();
		// the merchant app on two tablets of the store
		const tablets = [new PyroClient({ token }), new PyroClient({ token })];

		try {
			const orders = await packedOrders();

			// one tablet hands each order over while the other reports a
			// packaging failure
			const results = await Promise.all(
				orders.map((order) =>
					Promise.all(
						[GIVEN_TO_CUSTOMER, PACKAGING_FAILED].map((status, i) =>
							outcome(
								tablets[i].call(
									'order',
									'updateWarehouseStatus',
									order,
									status,
								),
								'warehouseStatus',
							),
						),
					),
				),
			);

			for (const [i, order] of orders.entries()) {
				const [handOver, failure] = results[i];
				const saved = await savedOrder(order);

				// the order is paid exactly when it was given to the customer
				if (handOver === GIVEN_TO_CUSTOMER) {
					expect(saved).toMatchObject({
						warehouseStatus: GIVEN_TO_CUSTOMER,
						isPaid: true,
					});
					expect(failure).toMatch(
						/changed its store status meanwhile|is not allowed/,
					);
				} else {
					expect(handOver).toMatch(
						/changed its store status meanwhile|is not allowed/,
					);
					expect(failure).toBe(PACKAGING_FAILED);
					expect(saved).toMatchObject({
						warehouseStatus: PACKAGING_FAILED,
						isPaid: false,
					});
				}
			}
		} finally {
			tablets.forEach((tablet) => tablet.close());
		}
	});
});
