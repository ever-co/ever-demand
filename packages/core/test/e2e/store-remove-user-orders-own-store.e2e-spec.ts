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
 * removeUserOrders (the merchant app's customers page) soft-deletes every
 * order a customer has at the store of its `storeId` argument. It checked the
 * role only, so store A's login could pass store B's id and hide store B's
 * orders of that customer from store B's lists and the customer's history
 * (T-3045). A store login now runs it on its own store only; admins on every
 * store of the tenant. A user id that is not 24 hex characters is refused
 * with a clear error instead of a BSON error.
 *
 * The calls go through the GraphQL API the merchant app uses, with each
 * store's login or the admin's; the database is the judge.
 */
describe("a store login and another store's customer orders (removeUserOrders)", () => {
	let mongo: MongoClient;
	let shop: PyroClient;
	let customerId: string;

	/** A new store with one product (10 in stock), and its login token. */
	async function storeWithProduct() {
		const warehouse = await createWarehouse();
		const product = await createProduct();
		await addProductToWarehouse(warehouse.id, product.id, 10, 1200);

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
			productId: product.id,
			token: warehouseLogin.token,
		};
	}

	type Store = Awaited<ReturnType<typeof storeWithProduct>>;

	/** A customer's order at `store`: 1 of its product. */
	async function orderAt(store: Store): Promise<string> {
		const order = await shop.call<{ _id: string }>(
			'warehouse-orders',
			'create',
			{
				warehouseId: store.warehouseId,
				userId: customerId,
				products: [{ productId: store.productId, count: 1 }],
			},
		);

		return order._id;
	}

	/** Whether each order is soft-deleted, from the database. */
	async function deleted(orderIds: string[]) {
		const orders = await mongo
			.db(DB_NAME)
			.collection('orders')
			.find({ _id: { $in: orderIds.map((id) => new ObjectId(id)) } })
			.toArray();

		return orderIds.map(
			(id) => orders.find((order) => String(order._id) === id)?.isDeleted,
		);
	}

	const removeUserOrders = (storeId: string, userId: string, token: string) =>
		gql<{ removeUserOrders: { number: number; modified: number } }>(
			`query Remove($storeId: String!, $userId: String!) {
				removeUserOrders(storeId: $storeId, userId: $userId) { number modified }
			}`,
			{ storeId, userId },
			token,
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
					email: `remove_orders_${unique()}@example.com`,
					firstName: 'Remove',
					lastName: 'Orders',
					apartment: '1',
					geoLocation: geoLocation(),
				},
				password: 'remove-orders-password',
			},
		);
		customerId = customer._id;
	});

	afterAll(async () => {
		shop?.close();
		await mongo?.close();
	});

	it("refuses store A's login on store B's id: store B's orders of the customer stay", async () => {
		const A = await storeWithProduct();
		const B = await storeWithProduct();
		const ordersB = [await orderAt(B), await orderAt(B)];

		const res = await removeUserOrders(B.warehouseId, customerId, A.token);

		expect(res.errors?.map((e) => e.message)).toEqual([
			'Not allowed: removeUserOrders',
		]);
		expect(res.data?.removeUserOrders ?? null).toBeNull();
		expect(await deleted(ordersB)).toEqual([false, false]);
	});

	it("lets store A's login soft-delete its own orders of the customer, never store B's", async () => {
		const A = await storeWithProduct();
		const B = await storeWithProduct();
		const orderA = await orderAt(A);
		const orderB = await orderAt(B);

		const res = await removeUserOrders(A.warehouseId, customerId, A.token);

		expect(res.errors).toBeUndefined();
		expect(res.data?.removeUserOrders).toEqual({ number: 1, modified: 1 });
		expect(await deleted([orderA, orderB])).toEqual([true, false]);
	});

	it("lets an admin soft-delete store B's orders of the customer", async () => {
		const B = await storeWithProduct();
		const ordersB = [await orderAt(B), await orderAt(B)];

		const res = await removeUserOrders(
			B.warehouseId,
			customerId,
			await defaultAdminToken(),
		);

		expect(res.errors).toBeUndefined();
		expect(res.data?.removeUserOrders).toEqual({ number: 2, modified: 2 });
		expect(await deleted(ordersB)).toEqual([true, true]);
	});

	it('refuses a user id that is not 24 hex characters with a clear error', async () => {
		const A = await storeWithProduct();
		const orderA = await orderAt(A);

		const res = await removeUserOrders(A.warehouseId, 'abc', A.token);

		expect(res.errors?.map((e) => e.message)).toEqual([
			"Invalid user id 'abc': expected a 24-character hex ObjectId string",
		]);
		expect(await deleted([orderA])).toEqual([false]);
	});
});
