import { MongoClient, ObjectId } from 'mongodb';
import {
	addProductToWarehouse,
	ANONYMOUS,
	createCarrier,
	createProduct,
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
 * A carrier login (the carrier app) changes its own orders only. Carrier B's
 * login used to set carrier A's orders delivered and paid: order
 * .updateCarrierStatus over socket.io and the GraphQL updateOrderCarrierStatus
 * checked the role only, and the carrier-orders listeners took any carrier
 * id. An order without a carrier was set delivered and paid before the
 * "no carrier" error, and a retry then succeeded (T-2987). Admins still
 * change the orders of every carrier of their tenant.
 *
 * The calls go through the socket.io routers and the GraphQL API the apps
 * use, with each carrier's login or the admin's; the database is the judge.
 * A carrier login takes only packed delivery orders (the ones the carrier
 * app offers, T-2995), so the store packs those orders first.
 */
describe("a carrier login and another carrier's orders", () => {
	/** OrderCarrierStatus.NoCarrier / CarrierSelectedOrder / CarrierPickedUpOrder / DeliveryCompleted */
	const NO_CARRIER = 0;
	const CARRIER_SELECTED_ORDER = 1;
	const CARRIER_PICKED_UP_ORDER = 2;
	const DELIVERY_COMPLETED = 5;
	/** OrderWarehouseStatus.PackagingFinished */
	const PACKAGING_FINISHED = 6;

	let mongo: MongoClient;
	let shop: PyroClient;
	/** the admin's login, packing orders for the store */
	let staff: PyroClient;
	let customerId: string;
	let warehouseId: string;
	let productId: string;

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

	/**
	 * A new order the store has packed (PackagingFinished): an order the
	 * carrier app offers to carriers.
	 */
	async function packedOrder(): Promise<string> {
		const orderId = await newOrder();

		await staff.call(
			'order',
			'updateWarehouseStatus',
			orderId,
			PACKAGING_FINISHED,
		);

		return orderId;
	}

	/** What the carrier writes change on an order, from the database. */
	async function savedOrder(orderId: string) {
		const order = await mongo
			.db(DB_NAME)
			.collection('orders')
			.findOne({ _id: new ObjectId(orderId) });

		return {
			carrier: order!.carrier == null ? null : String(order!.carrier),
			carrierStatus: order!.carrierStatus,
			isPaid: order!.isPaid,
			isCancelled: order!.isCancelled,
		};
	}

	/** The delivery count and skipped orders of a carrier, from the database. */
	async function savedCarrier(carrierId: string) {
		const carrier = await mongo
			.db(DB_NAME)
			.collection('carriers')
			.findOne({ _id: new ObjectId(carrierId) });

		return {
			numberOfDeliveries: carrier!.numberOfDeliveries,
			skippedOrderIds: carrier!.skippedOrderIds ?? [],
		};
	}

	const statusMutation = `mutation Status($orderId: String!, $status: OrderCarrierStatus!) {
		updateOrderCarrierStatus(orderId: $orderId, status: $status) { id carrierStatus isPaid }
	}`;

	/** The error message of a call, or `done` when it succeeded. */
	const outcome = (call: Promise<unknown>) =>
		call.then(
			() => 'done',
			(err: Error) => err.message,
		);

	/** The error message of a GraphQL call, or `done: <data>` when it succeeded. */
	const gqlOutcome = async (
		variables: Record<string, unknown>,
		token: string,
	) => {
		const res = await gql(statusMutation, variables, token);

		return res.errors?.[0]?.message ?? `done: ${JSON.stringify(res.data)}`;
	};

	const notThisCarriersOrder = expect.stringMatching(
		/^Not allowed: order .* is not this carrier's order$/,
	);

	beforeAll(async () => {
		mongo = await MongoClient.connect(MONGO_URL);
		// order calls need a login (T-3089): the fixtures are made by an admin,
		// which may order for any customer
		shop = new PyroClient({ token: await defaultAdminToken() });
		staff = new PyroClient({ token: await defaultAdminToken() });

		const warehouse = await createWarehouse();
		const product = await createProduct();
		await addProductToWarehouse(warehouse.id, product.id, 50, 1200);
		warehouseId = warehouse.id;
		productId = product.id;

		const customer = await shop.call<{ _id: string }>(
			'user-auth',
			'register',
			{
				user: {
					email: `own_carrier_${unique()}@example.com`,
					firstName: 'Own',
					lastName: 'Carrier',
					apartment: '1',
					geoLocation: geoLocation(),
				},
				password: 'own-carrier-password',
			},
		);
		customerId = customer._id;
	});

	afterAll(async () => {
		shop?.close();
		staff?.close();
		await mongo?.close();
	});

	it("refuses every order write of carrier B's login on carrier A's orders, and the orders and carrier A stay the same", async () => {
		const A = await carrierWithLogin();
		const B = await carrierWithLogin();
		const orderA = await packedOrder();
		const freeOrder = await packedOrder();
		const carrierAppA = new PyroClient({ token: A.token });
		const carrierAppB = new PyroClient({ token: B.token });

		try {
			// carrier A takes its order in the carrier app
			await carrierAppA.call(
				'carrier-orders',
				'selectedForDelivery',
				A.carrierId,
				[orderA],
			);

			const orderBefore = await savedOrder(orderA);
			const freeBefore = await savedOrder(freeOrder);
			const carrierBefore = await savedCarrier(A.carrierId);

			const socket: [string, string, unknown[]][] = [
				// DeliveryCompleted marks the order paid too
				['order', 'updateCarrierStatus', [orderA, DELIVERY_COMPLETED]],
				// every open order of carrier A
				[
					'carrier-orders',
					'updateStatus',
					[A.carrierId, DELIVERY_COMPLETED],
				],
				['carrier-orders', 'cancelDelivery', [A.carrierId, [orderA]]],
				[
					'carrier-orders',
					'selectedForDelivery',
					[A.carrierId, [freeOrder]],
				],
				['carrier-orders', 'skipOrders', [A.carrierId, [freeOrder]]],
			];

			const results: [string, string][] = [];

			for (const [router, method, args] of socket) {
				results.push([
					`${router}.${method}`,
					await outcome(carrierAppB.call(router, method, ...args)),
				]);
			}

			results.push([
				'updateOrderCarrierStatus',
				await gqlOutcome(
					{ orderId: orderA, status: 'DeliveryCompleted' },
					B.token,
				),
			]);

			expect(results).toEqual([
				['order.updateCarrierStatus', notThisCarriersOrder],
				[
					'carrier-orders.updateStatus',
					'Not allowed: carrier-orders.updateStatus',
				],
				[
					'carrier-orders.cancelDelivery',
					'Not allowed: carrier-orders.cancelDelivery',
				],
				[
					'carrier-orders.selectedForDelivery',
					'Not allowed: carrier-orders.selectedForDelivery',
				],
				[
					'carrier-orders.skipOrders',
					'Not allowed: carrier-orders.skipOrders',
				],
				['updateOrderCarrierStatus', notThisCarriersOrder],
			]);

			expect(await savedOrder(orderA)).toEqual(orderBefore);
			expect(orderBefore).toEqual({
				carrier: A.carrierId,
				carrierStatus: CARRIER_SELECTED_ORDER,
				isPaid: false,
				isCancelled: false,
			});
			expect(await savedOrder(freeOrder)).toEqual(freeBefore);
			expect(freeBefore).toMatchObject({
				carrier: null,
				carrierStatus: NO_CARRIER,
			});
			expect(await savedCarrier(A.carrierId)).toEqual(carrierBefore);
		} finally {
			carrierAppA.close();
			carrierAppB.close();
		}
	});

	it('refuses a carrier status on an order without a carrier, writes nothing, and the order can still be cancelled', async () => {
		const A = await carrierWithLogin();
		const order = await packedOrder();
		const carrierAppA = new PyroClient({ token: A.token });
		const adminToken = await defaultAdminToken();
		const admin = new PyroClient({ token: adminToken });

		try {
			// carrier A takes the order, then gives it back
			await carrierAppA.call(
				'carrier-orders',
				'selectedForDelivery',
				A.carrierId,
				[order],
			);
			await carrierAppA.call(
				'carrier-orders',
				'cancelDelivery',
				A.carrierId,
				[order],
			);
			const carrierBefore = await savedCarrier(A.carrierId);

			const noCarrier = expect.stringMatching(
				/^Order .* has no carrier, so its carrier status can not change!$/,
			);

			expect([
				await outcome(
					carrierAppA.call(
						'order',
						'updateCarrierStatus',
						order,
						DELIVERY_COMPLETED,
					),
				),
				await outcome(
					admin.call(
						'order',
						'updateCarrierStatus',
						order,
						DELIVERY_COMPLETED,
					),
				),
				// a retry is refused too
				await outcome(
					admin.call(
						'order',
						'updateCarrierStatus',
						order,
						DELIVERY_COMPLETED,
					),
				),
				await gqlOutcome(
					{ orderId: order, status: 'DeliveryCompleted' },
					adminToken,
				),
			]).toEqual([notThisCarriersOrder, noCarrier, noCarrier, noCarrier]);

			expect(await savedOrder(order)).toEqual({
				carrier: null,
				carrierStatus: NO_CARRIER,
				isPaid: false,
				isCancelled: false,
			});
			expect(await savedCarrier(A.carrierId)).toEqual(carrierBefore);

			await shop.call('warehouse-orders', 'cancel', order);
			expect((await savedOrder(order)).isCancelled).toBe(true);
		} finally {
			carrierAppA.close();
			admin.close();
		}
	});

	it("lets carrier A's login (the carrier app) deliver its own orders", async () => {
		const A = await carrierWithLogin();
		const first = await packedOrder();
		const second = await packedOrder();
		const skipped = await newOrder();
		const carrierAppA = new PyroClient({ token: A.token });

		try {
			const { numberOfDeliveries } = await savedCarrier(A.carrierId);

			await carrierAppA.call(
				'carrier-orders',
				'selectedForDelivery',
				A.carrierId,
				[first, second],
			);
			await carrierAppA.call(
				'carrier-orders',
				'skipOrders',
				A.carrierId,
				[skipped],
			);

			const pickedUp = await carrierAppA.call(
				'order',
				'updateCarrierStatus',
				first,
				CARRIER_PICKED_UP_ORDER,
			);
			expect(pickedUp.carrierStatus).toBe(CARRIER_PICKED_UP_ORDER);

			expect(
				await gqlOutcome(
					{ orderId: first, status: 'DeliveryCompleted' },
					A.token,
				),
			).toBe(
				`done: ${JSON.stringify({
					updateOrderCarrierStatus: {
						id: first,
						carrierStatus: DELIVERY_COMPLETED,
						isPaid: true,
					},
				})}`,
			);

			// the carrier's other open order
			await carrierAppA.call(
				'carrier-orders',
				'updateStatus',
				A.carrierId,
				DELIVERY_COMPLETED,
			);

			const delivered = {
				carrier: A.carrierId,
				carrierStatus: DELIVERY_COMPLETED,
				isPaid: true,
				isCancelled: false,
			};
			expect(await savedOrder(first)).toEqual(delivered);
			expect(await savedOrder(second)).toEqual(delivered);
			expect(await savedCarrier(A.carrierId)).toEqual({
				numberOfDeliveries: numberOfDeliveries + 2,
				skippedOrderIds: [skipped.toLowerCase()],
			});
		} finally {
			carrierAppA.close();
		}
	});

	it("lets an admin change carrier A's orders", async () => {
		const A = await carrierWithLogin();
		const order = await newOrder();
		const adminToken = await defaultAdminToken();
		const admin = new PyroClient({ token: adminToken });

		try {
			await admin.call(
				'carrier-orders',
				'selectedForDelivery',
				A.carrierId,
				[order],
			);
			await admin.call(
				'order',
				'updateCarrierStatus',
				order,
				CARRIER_PICKED_UP_ORDER,
			);
			expect(
				await gqlOutcome(
					{ orderId: order, status: 'DeliveryCompleted' },
					adminToken,
				),
			).toMatch(/^done: /);

			expect(await savedOrder(order)).toEqual({
				carrier: A.carrierId,
				carrierStatus: DELIVERY_COMPLETED,
				isPaid: true,
				isCancelled: false,
			});
		} finally {
			admin.close();
		}
	});
});
