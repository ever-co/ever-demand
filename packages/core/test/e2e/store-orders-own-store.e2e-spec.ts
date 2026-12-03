import { MongoClient, ObjectId } from 'mongodb';
import {
	addProductToWarehouse,
	ANONYMOUS,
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
 * A store login (the merchant app) changes its own store's orders only.
 * Store A's login used to change store B's orders: order.paid and
 * order.updateWarehouseStatus over socket.io and the GraphQL
 * updateOrderWarehouseStatus checked the role only, and order.addProducts /
 * order.decreaseOrderProducts compared the order with the store id the
 * caller sent, not with the login (T-2967). Admins still change the orders of
 * every store of their tenant.
 *
 * The calls go through the socket.io routers and the GraphQL API the apps
 * use, with each store's login or the admin's; the database is the judge.
 */
describe("a store login and another store's orders", () => {
	/** OrderWarehouseStatus.PackagingStarted / PackagingFinished */
	const PACKAGING_STARTED = 5;
	const PACKAGING_FINISHED = 6;
	/** OrderCarrierStatus.DeliveryCompleted */
	const DELIVERY_COMPLETED = 5;

	let mongo: MongoClient;
	let shop: PyroClient;
	let customerId: string;

	/** A new store with two products (10 of each), and its login token. */
	async function storeWithProducts() {
		const warehouse = await createWarehouse();
		const productIds: string[] = [];

		for (let i = 0; i < 2; i++) {
			const product = await createProduct();
			await addProductToWarehouse(warehouse.id, product.id, 10, 1200);
			productIds.push(product.id);
		}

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
			productIds,
			token: warehouseLogin.token,
		};
	}

	type Store = Awaited<ReturnType<typeof storeWithProducts>>;

	/** A customer's order at `store`: 2 of its first product, 3 of its second. */
	async function orderAt(store: Store): Promise<string> {
		const [first, second] = store.productIds;
		const order = await shop.call<{ _id: string }>(
			'warehouse-orders',
			'create',
			{
				warehouseId: store.warehouseId,
				userId: customerId,
				products: [
					{ productId: first, count: 2 },
					{ productId: second, count: 3 },
				],
			},
		);

		return order._id;
	}

	/** What the order writes change, from the database. */
	async function savedOrder(orderId: string) {
		const order = await mongo
			.db(DB_NAME)
			.collection('orders')
			.findOne({ _id: new ObjectId(orderId) });

		return {
			isPaid: order!.isPaid,
			warehouseStatus: order!.warehouseStatus,
			lines: order!.products.map(
				(line: any) => `${String(line.product._id)} x ${line.count}`,
			),
		};
	}

	/** Stock and sold count of every product of the store, from the database. */
	async function storeCounts(warehouseId: string) {
		const store = await mongo
			.db(DB_NAME)
			.collection('warehouses')
			.findOne({ _id: new ObjectId(warehouseId) });

		const counts: Record<string, { count: number; soldCount: number }> = {};
		for (const p of store!.products) {
			counts[String(p.product)] = {
				count: p.count,
				soldCount: p.soldCount,
			};
		}

		return counts;
	}

	const statusMutation = `mutation Status($orderId: String!, $status: OrderWarehouseStatus!) {
		updateOrderWarehouseStatus(orderId: $orderId, status: $status) { id warehouseStatus }
	}`;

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
		shop = new PyroClient({ token: await defaultAdminToken() });

		const customer = await shop.call<{ _id: string }>(
			'user-auth',
			'register',
			{
				user: {
					email: `own_orders_${unique()}@example.com`,
					firstName: 'Own',
					lastName: 'Orders',
					apartment: '1',
					geoLocation: geoLocation(),
				},
				password: 'own-orders-password',
			},
		);
		customerId = customer._id;
	});

	afterAll(async () => {
		shop?.close();
		await mongo?.close();
	});

	it("refuses every order write of store A's login on store B's order, and the order and stock stay the same", async () => {
		const A = await storeWithProducts();
		const B = await storeWithProducts();
		const [firstB, secondB] = B.productIds;
		const orderB = await orderAt(B);
		const merchantA = new PyroClient({ token: A.token });

		try {
			const before = await savedOrder(orderB);
			const stockBefore = await storeCounts(B.warehouseId);

			const socket: [string, unknown[]][] = [
				['paid', [orderB]],
				['updateWarehouseStatus', [orderB, PACKAGING_FINISHED]],
				// DeliveryCompleted marks the order paid too
				['updateCarrierStatus', [orderB, DELIVERY_COMPLETED]],
				[
					'addProducts',
					[orderB, [{ productId: firstB, count: 1 }], B.warehouseId],
				],
				[
					'decreaseOrderProducts',
					[orderB, [{ productId: secondB, count: 1 }], B.warehouseId],
				],
			];

			const results: [string, string][] = [];

			for (const [method, args] of socket) {
				results.push([
					`order.${method}`,
					await outcome(merchantA.call('order', method, ...args)),
				]);
			}

			const graphql = await gql(
				statusMutation,
				{ orderId: orderB, status: 'PackagingFinished' },
				A.token,
			);
			results.push([
				'updateOrderWarehouseStatus',
				graphql.errors?.[0]?.message ??
					`done: ${JSON.stringify(graphql.data)}`,
			]);

			const notOwnOrder = expect.stringMatching(
				/^Not allowed: order .* belongs to another store$/,
			);
			expect(results).toEqual([
				['order.paid', notOwnOrder],
				['order.updateWarehouseStatus', notOwnOrder],
				['order.updateCarrierStatus', notOwnOrder],
				['order.addProducts', 'Not allowed: order.addProducts'],
				[
					'order.decreaseOrderProducts',
					'Not allowed: order.decreaseOrderProducts',
				],
				['updateOrderWarehouseStatus', notOwnOrder],
			]);

			// store A's own id does not open store B's order either
			for (const method of ['addProducts', 'decreaseOrderProducts']) {
				await expect(
					merchantA.call(
						'order',
						method,
						orderB,
						[{ productId: secondB, count: 1 }],
						A.warehouseId,
					),
				).rejects.toThrow(/belongs to another store/);
			}

			expect(await savedOrder(orderB)).toEqual(before);
			expect(before).toEqual({
				isPaid: false,
				warehouseStatus: 0,
				lines: [`${firstB} x 2`, `${secondB} x 3`],
			});
			expect(await storeCounts(B.warehouseId)).toEqual(stockBefore);
		} finally {
			merchantA.close();
		}
	});

	it("lets store B's login (the merchant app) change its own order", async () => {
		const B = await storeWithProducts();
		const [firstB, secondB] = B.productIds;
		const orderB = await orderAt(B);
		const merchantB = new PyroClient({ token: B.token });

		try {
			await merchantB.call(
				'order',
				'addProducts',
				orderB,
				[{ productId: firstB, count: 1 }],
				B.warehouseId,
			);
			await merchantB.call(
				'order',
				'decreaseOrderProducts',
				orderB,
				[{ productId: secondB, count: 1 }],
				B.warehouseId,
			);
			expect(
				(
					await gqlData(
						statusMutation,
						{ orderId: orderB, status: 'PackagingStarted' },
						B.token,
					)
				).updateOrderWarehouseStatus.warehouseStatus,
			).toBe(PACKAGING_STARTED);
			await merchantB.call(
				'order',
				'updateWarehouseStatus',
				orderB,
				PACKAGING_FINISHED,
			);
			await merchantB.call('order', 'paid', orderB);

			expect(await savedOrder(orderB)).toEqual({
				isPaid: true,
				warehouseStatus: PACKAGING_FINISHED,
				lines: [`${firstB} x 3`, `${secondB} x 2`],
			});
			expect(await storeCounts(B.warehouseId)).toEqual({
				[firstB]: { count: 7, soldCount: 3 },
				[secondB]: { count: 8, soldCount: 2 },
			});
		} finally {
			merchantB.close();
		}
	});

	it("lets an admin change store B's order", async () => {
		const B = await storeWithProducts();
		const [firstB, secondB] = B.productIds;
		const orderB = await orderAt(B);
		const adminToken = await defaultAdminToken();
		const admin = new PyroClient({ token: adminToken });

		try {
			await admin.call(
				'order',
				'addProducts',
				orderB,
				[{ productId: firstB, count: 1 }],
				B.warehouseId,
			);
			await admin.call(
				'order',
				'decreaseOrderProducts',
				orderB,
				[{ productId: secondB, count: 1 }],
				B.warehouseId,
			);
			expect(
				(
					await gqlData(
						statusMutation,
						{ orderId: orderB, status: 'PackagingStarted' },
						adminToken,
					)
				).updateOrderWarehouseStatus.warehouseStatus,
			).toBe(PACKAGING_STARTED);
			await admin.call(
				'order',
				'updateWarehouseStatus',
				orderB,
				PACKAGING_FINISHED,
			);
			await admin.call('order', 'paid', orderB);

			expect(await savedOrder(orderB)).toEqual({
				isPaid: true,
				warehouseStatus: PACKAGING_FINISHED,
				lines: [`${firstB} x 3`, `${secondB} x 2`],
			});
		} finally {
			admin.close();
		}
	});
});
