import { expect, test } from '@playwright/test';
import {
	createStoreWithProduct,
	geoLocation,
	PyroClient,
	unique,
} from './api-helpers';

test.describe.configure({ mode: 'serial' });

/** The socket.io "pyro" RPC of the apps: register, order, order statuses. */
test.describe('socket.io pyro routers', () => {
	const pyro = new PyroClient();
	/** the customer's shop: order calls take the customer's login (T-3089) */
	let shop: PyroClient;
	let storeId: string;
	let productId: string;
	let storeToken: string;
	// entities arrive as JSON over socket.io: `_id`, not the `id` getter
	let user: { _id: string; email: string };
	let orderId: string;

	test.beforeAll(async () => {
		({ storeId, productId, storeToken } = await createStoreWithProduct(
			5,
			900,
		));
	});

	test.afterAll(() => {
		pyro.close();
		shop?.close();
	});

	test('user-auth.register and login', async () => {
		const email = `e2e_pyro_${unique()}@example.com`;

		// the shops register with registerWithToken and keep the customer's login
		const registered = await pyro.call<{ user: typeof user; token: string }>(
			'user-auth',
			'registerWithToken',
			{
				user: { email, firstName: 'Pyro', apartment: '2', geoLocation: geoLocation() },
				password: 'e2e-password',
			},
		);
		user = registered.user;
		shop = new PyroClient({ token: registered.token });
		expect(user.email).toBe(email);

		const login = await pyro.call('user-auth', 'login', email, 'e2e-password');
		expect(login.user._id).toBe(user._id);
	});

	test('warehouse-orders.create takes the stock', async () => {
		const order = await shop.call('warehouse-orders', 'create', {
			warehouseId: storeId,
			userId: user._id,
			products: [{ productId, count: 2 }],
		});
		orderId = order._id;

		expect(order.products[0]).toMatchObject({ count: 2, price: 900 });

		const subscription = await pyro.observe('warehouse', 'get', storeId, true);
		const store = await subscription.next();
		subscription.unsubscribe();

		const stock = store.products.find((p) => (p.product._id ?? p.product) === productId);
		expect(stock).toMatchObject({ count: 3, soldCount: 2 });
	});

	test('order.get pushes the warehouse status changes', async () => {
		const subscription = await shop.observe('order', 'get', orderId);
		await subscription.next((o) => o?._id === orderId);

		await shop.call('order', 'confirm', orderId);
		// a merchant action: the store logs in through the socket handshake
		const merchant = new PyroClient({ token: storeToken });
		try {
			await merchant.call('order', 'updateWarehouseStatus', orderId, 6);
		} finally {
			merchant.close();
		}

		const pushed = await subscription.next((o) => o.warehouseStatus === 6);
		subscription.unsubscribe();

		expect(pushed).toMatchObject({ _id: orderId, isConfirmed: true, warehouseStatus: 6 });
	});

	test('a cancelled order gives its stock back', async () => {
		const order = await shop.call('warehouse-orders', 'create', {
			warehouseId: storeId,
			userId: user._id,
			products: [{ productId, count: 1 }],
		});

		expect((await shop.call('warehouse-orders', 'cancel', order._id)).isCancelled).toBe(true);

		const subscription = await pyro.observe('warehouse', 'get', storeId, true);
		const store = await subscription.next();
		subscription.unsubscribe();

		expect(store.products.find((p) => (p.product._id ?? p.product) === productId).count).toBe(3);
	});
});
