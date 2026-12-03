import { MongoClient, ObjectId } from 'mongodb';
import {
	addProductToWarehouse,
	ANONYMOUS,
	createProduct,
	createWarehouse,
	geoLocation,
	gqlData,
	PyroClient,
	unique,
} from './helpers';
import { DB_NAME, MONGO_URL } from './server';

/**
 * A merchant edits a product in the merchant app while customers order it.
 * The app's edit popup sends the stock with the save only when the merchant
 * changed it: the count it read when the popup opened may be older than the
 * last order. warehouse-products.saveUpdated then keeps the stock as the
 * orders left it, and still writes a stock the merchant set.
 *
 * The calls go through the socket.io routers the apps use, with the store's
 * login; the database is the judge.
 */
describe('a merchant saving a product while orders take its stock', () => {
	let mongo: MongoClient;
	// the customer's shop app, with the login token it gets at registration
	let shop: PyroClient;
	let customerId: string;

	/** A new store with `count` items of a new product, and its merchant app. */
	async function storeWithProduct(count: number) {
		const warehouse = await createWarehouse();
		const product = await createProduct();
		await addProductToWarehouse(warehouse.id, product.id, count, 1200);

		const { warehouseLogin } = await gqlData<{
			warehouseLogin: { token: string };
		}>(
			`mutation Login($username: String!) {
				warehouseLogin(username: $username, password: "store-password") { token }
			}`,
			{ username: warehouse.username },
			ANONYMOUS,
		);
		const merchant = new PyroClient({ token: warehouseLogin.token });

		return { warehouseId: warehouse.id, productId: product.id, merchant };
	}

	/** The product as the merchant app reads it when it opens the edit popup. */
	async function openProduct(
		merchant: PyroClient,
		warehouseId: string,
		productId: string,
	): Promise<Record<string, any>> {
		const products = await merchant.observe<Record<string, any>[]>(
			'warehouse-products',
			'get',
			warehouseId,
		);

		try {
			const list = await products.next();
			const opened = list.find(
				(warehouseProduct) =>
					warehouseProduct.product._id === productId,
			);
			expect(opened).toBeDefined();
			return opened!;
		} finally {
			products.unsubscribe();
		}
	}

	/** Stock, sold count and price of the product, from the database. */
	async function stored(warehouseId: string, productId: string) {
		const store = await mongo
			.db(DB_NAME)
			.collection('warehouses')
			.findOne({ _id: new ObjectId(warehouseId) });
		const { count, soldCount, price } = store!.products.find(
			(p: any) => String(p.product) === productId,
		);

		return { count, soldCount, price };
	}

	/** A customer orders `count` items: the order takes them from the stock. */
	function order(warehouseId: string, productId: string, count: number) {
		return shop.call('warehouse-orders', 'create', {
			warehouseId,
			userId: customerId,
			products: [{ productId, count }],
		});
	}

	beforeAll(async () => {
		mongo = await MongoClient.connect(MONGO_URL);

		// order calls need the customer's login (T-3089)
		const signup = new PyroClient();
		let registered: { user: { _id: string }; token: string };
		try {
			registered = await signup.call<{
				user: { _id: string };
				token: string;
			}>('user-auth', 'registerWithToken', {
				user: {
					email: `stock_${unique()}@example.com`,
					firstName: 'Stock',
					lastName: 'Customer',
					apartment: '1',
					geoLocation: geoLocation(),
				},
				password: 'stock-password',
			});
		} finally {
			signup.close();
		}
		const { user, token } = registered;

		customerId = user._id;
		shop = new PyroClient({ token });
	});

	afterAll(async () => {
		shop?.close();
		await mongo?.close();
	});

	it('a save that leaves the count out (the merchant changed only the price) keeps the items an order took', async () => {
		const { warehouseId, productId, merchant } = await storeWithProduct(10);

		try {
			// the merchant opens the product: 10 in stock
			const opened = await openProduct(merchant, warehouseId, productId);
			expect(opened.count).toBe(10);

			// meanwhile a customer orders 2
			await order(warehouseId, productId, 2);
			expect(await stored(warehouseId, productId)).toMatchObject({
				count: 8,
				soldCount: 2,
			});

			// the merchant saves a new price; the app leaves the count out
			const { count, ...withoutCount } = opened;
			await merchant.call(
				'warehouse-products',
				'saveUpdated',
				warehouseId,
				{
					...withoutCount,
					price: 999,
				},
			);

			expect(await stored(warehouseId, productId)).toEqual({
				count: 8,
				soldCount: 2,
				price: 999,
			});

			// and the stock is still there to order: 8 more, not 10
			await expect(order(warehouseId, productId, 9)).rejects.toThrow(
				/more products than available/,
			);
			await order(warehouseId, productId, 8);
			expect(await stored(warehouseId, productId)).toMatchObject({
				count: 0,
				soldCount: 10,
			});
		} finally {
			merchant.close();
		}
	});

	it('a save with the count the merchant set writes it, and the sold count of the orders stays', async () => {
		const { warehouseId, productId, merchant } = await storeWithProduct(10);

		try {
			const opened = await openProduct(merchant, warehouseId, productId);
			await order(warehouseId, productId, 2);

			// the merchant sets the stock to 20 on purpose
			await merchant.call(
				'warehouse-products',
				'saveUpdated',
				warehouseId,
				{
					...opened,
					count: 20,
					price: 999,
				},
			);

			expect(await stored(warehouseId, productId)).toEqual({
				count: 20,
				soldCount: 2,
				price: 999,
			});
		} finally {
			merchant.close();
		}
	});

	it('a save with a null count writes no count', async () => {
		const { warehouseId, productId, merchant } = await storeWithProduct(10);

		try {
			const opened = await openProduct(merchant, warehouseId, productId);
			await order(warehouseId, productId, 2);

			await merchant.call(
				'warehouse-products',
				'saveUpdated',
				warehouseId,
				{
					...opened,
					count: null,
				},
			);

			expect(await stored(warehouseId, productId)).toMatchObject({
				count: 8,
				soldCount: 2,
			});
		} finally {
			merchant.close();
		}
	});
});
