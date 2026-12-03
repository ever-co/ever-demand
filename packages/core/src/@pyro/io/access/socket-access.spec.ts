import fs from 'fs';
import path from 'path';
import { SOCKET_ACCESS } from './socket-access';
import { isAllowed } from '../../../graphql/access/graphql-access';

// invite.create reads the invites flag (envalid is ESM-only under Jest)
jest.mock('../../../env', () => ({ env: { SETTING_INVITES_ENABLED: false } }));

/** `<router>.<method>` of every @asyncListener / @observableListener of the services. */
function socketListeners(): string[] {
	const root = path.join(__dirname, '..', '..', '..', 'services');
	const keys = new Set<string>();

	const walk = (dir: string) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);

			if (entry.isDirectory()) {
				walk(full);
				continue;
			}

			if (
				!entry.name.endsWith('.ts') ||
				entry.name.endsWith('.spec.ts')
			) {
				continue;
			}

			const text = fs.readFileSync(full, 'utf8');
			const router = /@routerName\('([^']+)'\)/.exec(text)?.[1];

			if (!router) {
				continue;
			}

			const listener =
				/@(?:asyncListener|observableListener)\(\)\s*(?:@[^\n]*\n\s*)*(?:async\s+)?(?:get\s+)?(\w+)\s*[(<]/g;

			for (const [, method] of text.matchAll(listener)) {
				keys.add(`${router}.${method}`);
			}
		}
	};

	walk(root);

	return [...keys].sort();
}

describe('SOCKET_ACCESS', () => {
	it('has an entry for every socket listener (unlisted ones are refused)', () => {
		const listeners = socketListeners();
		expect(listeners.length).toBeGreaterThan(110);
		expect(listeners.filter((key) => !(key in SOCKET_ACCESS))).toEqual([]);
	});

	it('lists no listener the services do not have', () => {
		const listeners = new Set(socketListeners());
		expect(
			Object.keys(SOCKET_ACCESS).filter((key) => !listeners.has(key)),
		).toEqual([]);
	});

	it('keeps logins, money and catalog writes away from anonymous sockets', () => {
		const anonymous = { tenantId: 'tenant-a' };

		for (const key of [
			'warehouse.register',
			'carrier.register',
			'order.paid',
			'warehouse-products.changePrice',
			'warehouse-products.add',
			'carrier.updateById',
			'warehouse.save',
			'warehouse-carriers.updatePassword',
			'geo-location-orders.getOrdersForWork',
			'product.save',
		]) {
			expect([key, isAllowed(SOCKET_ACCESS[key], anonymous)]).toEqual([
				key,
				false,
			]);
		}
	});

	it('keeps the shop flows open inside a tenant', () => {
		const anonymous = { tenantId: 'tenant-a' };

		for (const key of [
			'user-auth.register',
			'user-auth.registerWithToken',
			'order.getStripeCurrency',
			'geo-location-warehouses.get',
			'device.create',
		]) {
			expect([key, isAllowed(SOCKET_ACCESS[key], anonymous)]).toEqual([
				key,
				true,
			]);
		}
	});

	it('keeps staff from making stores', () => {
		const staff = {
			tenantId: 't',
			actor: {
				id: 's',
				role: 'admin' as const,
				tenantRole: 'staff' as const,
			},
		};
		expect(isAllowed(SOCKET_ACCESS['warehouse.register'], staff)).toBe(
			false,
		);
		expect(isAllowed(SOCKET_ACCESS['carrier.register'], staff)).toBe(false);
	});
});

describe('order listeners: no anonymous socket, the roles that take part in an order (T-3089)', () => {
	const t = '0000000000000000000000aa';
	const as = (role: 'admin' | 'user' | 'warehouse' | 'carrier') => ({
		tenantId: t,
		actor: { id: 'x1', role, ...(role === 'admin' ? { tenantRole: 'staff' as const } : {}) },
	});
	const anonymous = { tenantId: t };

	/** every order listener that takes an order id (or creates an order) and who may call it */
	const orderListeners: Record<
		string,
		{ user: boolean; warehouse: boolean; carrier: boolean }
	> = {
		'order.get': { user: true, warehouse: true, carrier: true },
		'order.payWithStripe': { user: true, warehouse: false, carrier: false },
		'order.confirm': { user: true, warehouse: false, carrier: false },
		'order.refundWithStripe': { user: true, warehouse: true, carrier: false },
		'order.removeProducts': { user: true, warehouse: true, carrier: false },
		'order.addProductComment': { user: true, warehouse: true, carrier: false },
		'order.cancel': { user: true, warehouse: true, carrier: false },
		'warehouse-orders.create': { user: true, warehouse: true, carrier: false },
		'warehouse-orders.createByProductType': {
			user: true,
			warehouse: true,
			carrier: false,
		},
		'warehouse-orders.userComplete': { user: true, warehouse: true, carrier: false },
		'warehouse-orders.addMore': { user: true, warehouse: true, carrier: false },
		'warehouse-orders.cancel': { user: true, warehouse: true, carrier: false },
	};

	it('refuses an anonymous socket on every one of them', () => {
		for (const key of Object.keys(orderListeners)) {
			expect([key, isAllowed(SOCKET_ACCESS[key], anonymous, ['o1'])]).toEqual([
				key,
				false,
			]);
		}
	});

	it('lets admins in on every one of them', () => {
		for (const key of Object.keys(orderListeners)) {
			expect([key, isAllowed(SOCKET_ACCESS[key], as('admin'), ['o1'])]).toEqual([
				key,
				true,
			]);
		}
	});

	it('lets the customer, store and carrier logins in only where they take part (the service checks the order)', () => {
		for (const [key, who] of Object.entries(orderListeners)) {
			for (const role of ['user', 'warehouse', 'carrier'] as const) {
				expect([
					key,
					role,
					isAllowed(SOCKET_ACCESS[key], as(role), ['o1']),
				]).toEqual([key, role, who[role]]);
			}
		}
	});

	it('keeps the order listeners of the services in the table (none left public by order id)', () => {
		for (const key of Object.keys(SOCKET_ACCESS)) {
			if (key.startsWith('order.') || key.startsWith('warehouse-orders.')) {
				expect([key, SOCKET_ACCESS[key] === 'public']).toEqual([
					key,
					key === 'order.getStripeCurrency',
				]);
			}
		}
	});
});

describe("store product writes: a store's own store only (T-2963)", () => {
	const t = '0000000000000000000000aa';
	const storeA = {
		tenantId: t,
		actor: { id: 'storeA', role: 'warehouse' as const },
	};
	const staff = {
		tenantId: t,
		actor: {
			id: 'a',
			role: 'admin' as const,
			tenantRole: 'staff' as const,
		},
	};
	const carrier = {
		tenantId: t,
		actor: { id: 'storeA', role: 'carrier' as const },
	};

	/** warehouse-products listeners that change a store's products */
	const writes = Object.keys(SOCKET_ACCESS)
		.filter(
			(key) =>
				key.startsWith('warehouse-products.') &&
				SOCKET_ACCESS[key] !== 'public',
		)
		.sort();

	it('covers every product write of a store', () => {
		expect(writes).toEqual(
			[
				'add',
				'changePrice',
				'changeProductAvailability',
				'changeProductDelivery',
				'changeProductTakeaway',
				'decreaseCount',
				'decreaseSoldCount',
				'increaseCount',
				'increaseSoldCount',
				'remove',
				'saveUpdated',
			].map((method) => `warehouse-products.${method}`),
		);
	});

	it("lets a store login change its own store's products, never another store's", () => {
		for (const key of writes) {
			const access = SOCKET_ACCESS[key];

			expect([
				key,
				isAllowed(access, storeA, ['storeA', 'p', 1]),
			]).toEqual([key, true]);
			expect([
				key,
				isAllowed(access, storeA, ['storeB', 'p', 1]),
			]).toEqual([key, false]);
			// no store id, or one that is not a plain id
			expect([key, isAllowed(access, storeA)]).toEqual([key, false]);
			expect([key, isAllowed(access, storeA, [['storeA']])]).toEqual([
				key,
				false,
			]);
		}
	});

	it('lets admins (any tenant role) change the products of every store of their tenant', () => {
		for (const key of writes) {
			expect([
				key,
				isAllowed(SOCKET_ACCESS[key], staff, ['storeB']),
			]).toEqual([key, true]);
			expect([
				key,
				isAllowed(SOCKET_ACCESS[key], carrier, ['storeA']),
			]).toEqual([key, false]);
		}
	});

	it('reads the store id from the first argument, the warehouseId of each listener', () => {
		const source = fs.readFileSync(
			path.join(
				__dirname,
				'..',
				'..',
				'..',
				'services',
				'warehouses',
				'WarehousesProductsService.ts',
			),
			'utf8',
		);

		for (const key of writes) {
			const method = key.split('.')[1];
			const firstParam = new RegExp(
				`@asyncListener\\(\\)\\s*async\\s+${method}\\s*\\(\\s*(\\w+)\\s*:`,
			).exec(source)?.[1];

			expect([key, firstParam]).toEqual([key, 'warehouseId']);
		}
	});
});

/**
 * warehouse.updatePassword checks the current password, then sets a new one:
 * store A's login must not try passwords on store B (T-3043). Admins change
 * every store's (the admin app's store page).
 */
describe("warehouse.updatePassword: a store's own password only (T-3043)", () => {
	const key = 'warehouse.updatePassword';
	const t = '0000000000000000000000aa';
	const password = { current: 'guess', new: 'taken-over' };
	const storeA = {
		tenantId: t,
		actor: { id: 'storeA', role: 'warehouse' as const },
	};
	const staff = {
		tenantId: t,
		actor: {
			id: 'a',
			role: 'admin' as const,
			tenantRole: 'staff' as const,
		},
	};

	it('limits a store login to the store id in the first argument', () => {
		expect(SOCKET_ACCESS[key]).toEqual({
			roles: ['admin', 'warehouse'],
			ownRecord: { roles: ['warehouse'], arg: 0 },
		});
	});

	it("lets a store login change its own password, never another store's", () => {
		const access = SOCKET_ACCESS[key];

		expect(isAllowed(access, storeA, ['storeA', password])).toBe(true);
		expect(isAllowed(access, storeA, ['storeB', password])).toBe(false);
		// no store id, or one that is not a plain id
		expect(isAllowed(access, storeA)).toBe(false);
		expect(isAllowed(access, storeA, [['storeA'], password])).toBe(false);
	});

	it('lets admins (any tenant role) change every store password, and no carrier or anonymous socket', () => {
		const access = SOCKET_ACCESS[key];

		expect(isAllowed(access, staff, ['storeB', password])).toBe(true);
		expect(
			isAllowed(
				access,
				{ tenantId: t, actor: { id: 'storeA', role: 'carrier' } },
				['storeA', password],
			),
		).toBe(false);
		expect(isAllowed(access, { tenantId: t }, ['storeA', password])).toBe(
			false,
		);
	});

	it('reads the store id from the first argument of WarehousesService.updatePassword', () => {
		const source = fs.readFileSync(
			path.join(
				__dirname,
				'..',
				'..',
				'..',
				'services',
				'warehouses',
				'WarehousesService.ts',
			),
			'utf8',
		);

		expect(
			/@asyncListener\(\)\s*async\s+updatePassword\s*\(\s*(\w+)\s*:\s*Warehouse\['id'\]\s*,/.exec(
				source,
			)?.[1],
		).toBe('id');
	});
});

describe("store order writes: a store's own orders only (T-2967)", () => {
	const t = '0000000000000000000000aa';
	const storeA = {
		tenantId: t,
		actor: { id: 'storeA', role: 'warehouse' as const },
	};
	const staff = {
		tenantId: t,
		actor: {
			id: 'a',
			role: 'admin' as const,
			tenantRole: 'staff' as const,
		},
	};
	const carrier = {
		tenantId: t,
		actor: { id: 'storeA', role: 'carrier' as const },
	};

	/** order listeners that take the store of the order as an argument */
	const withStore = ['order.addProducts', 'order.decreaseOrderProducts'];
	const products = [{ productId: 'p1', count: 1 }];

	it("lets a store login change its own store's orders, never another store's", () => {
		for (const key of withStore) {
			const access = SOCKET_ACCESS[key];

			expect([
				key,
				isAllowed(access, storeA, ['o1', products, 'storeA']),
			]).toEqual([key, true]);
			expect([
				key,
				isAllowed(access, storeA, ['o1', products, 'storeB']),
			]).toEqual([key, false]);
			// no store id, or one that is not a plain id
			expect([key, isAllowed(access, storeA, ['o1', products])]).toEqual([
				key,
				false,
			]);
			expect([
				key,
				isAllowed(access, storeA, ['o1', products, ['storeA']]),
			]).toEqual([key, false]);
		}
	});

	it('lets admins (any tenant role) change the orders of every store of their tenant', () => {
		for (const key of withStore) {
			expect([
				key,
				isAllowed(SOCKET_ACCESS[key], staff, [
					'o1',
					products,
					'storeB',
				]),
			]).toEqual([key, true]);
			expect([
				key,
				isAllowed(SOCKET_ACCESS[key], carrier, [
					'o1',
					products,
					'storeA',
				]),
			]).toEqual([key, false]);
		}
	});

	it('reads the store id from the third argument, the warehouseId of each listener', () => {
		const source = fs.readFileSync(
			path.join(
				__dirname,
				'..',
				'..',
				'..',
				'services',
				'orders',
				'OrdersService.ts',
			),
			'utf8',
		);

		for (const key of withStore) {
			const method = key.split('.')[1];
			const params = new RegExp(
				`@asyncListener\\(\\)\\s*async\\s+${method}\\s*\\(([^)]*)\\)`,
			).exec(source)?.[1];
			const names = (params ?? '')
				.replace(/\/\/[^\n]*/g, '')
				.split(',')
				.map((param) => /^\s*(\w+)/.exec(param)?.[1]);

			expect([key, names[2]]).toEqual([key, 'warehouseId']);
		}
	});

	it('leaves paid and updateWarehouseStatus to the store roles: OrdersService checks the store of the order', () => {
		for (const key of ['order.paid', 'order.updateWarehouseStatus']) {
			expect([
				key,
				isAllowed(SOCKET_ACCESS[key], storeA, ['o1']),
			]).toEqual([key, true]);
			expect([
				key,
				isAllowed(SOCKET_ACCESS[key], carrier, ['o1']),
			]).toEqual([key, false]);
		}
	});
});

describe("carrier order writes: a carrier's own orders only (T-2987)", () => {
	const t = '0000000000000000000000aa';
	const carrierA = {
		tenantId: t,
		actor: { id: 'carrierA', role: 'carrier' as const },
	};
	const staff = {
		tenantId: t,
		actor: {
			id: 'a',
			role: 'admin' as const,
			tenantRole: 'staff' as const,
		},
	};
	const store = {
		tenantId: t,
		actor: { id: 'carrierA', role: 'warehouse' as const },
	};

	/** carrier-orders listeners that change the orders of the carrier they name */
	const writes = [
		'carrier-orders.selectedForDelivery',
		'carrier-orders.skipOrders',
		'carrier-orders.updateStatus',
		'carrier-orders.cancelDelivery',
	];

	it("lets a carrier login change its own orders, never another carrier's", () => {
		for (const key of writes) {
			const access = SOCKET_ACCESS[key];

			expect([
				key,
				isAllowed(access, carrierA, ['carrierA', ['o1']]),
			]).toEqual([key, true]);
			expect([
				key,
				isAllowed(access, carrierA, ['carrierB', ['o1']]),
			]).toEqual([key, false]);
			// no carrier id, or one that is not a plain id
			expect([key, isAllowed(access, carrierA)]).toEqual([key, false]);
			expect([
				key,
				isAllowed(access, carrierA, [['carrierA'], ['o1']]),
			]).toEqual([key, false]);
		}
	});

	it('lets admins (any tenant role) change the orders of every carrier of their tenant, and no store', () => {
		for (const key of writes) {
			expect([
				key,
				isAllowed(SOCKET_ACCESS[key], staff, ['carrierB', ['o1']]),
			]).toEqual([key, true]);
			expect([
				key,
				isAllowed(SOCKET_ACCESS[key], store, ['carrierA', ['o1']]),
			]).toEqual([key, false]);
		}
	});

	it('reads the carrier id from the first argument, the carrierId of each listener', () => {
		const source = fs.readFileSync(
			path.join(
				__dirname,
				'..',
				'..',
				'..',
				'services',
				'carriers',
				'CarriersOrdersService.ts',
			),
			'utf8',
		);

		for (const key of writes) {
			const method = key.split('.')[1];
			const firstParam = new RegExp(
				`@asyncListener\\(\\)\\s*async\\s+${method}\\s*\\(\\s*(\\w+)\\s*:`,
			).exec(source)?.[1];

			expect([key, firstParam]).toEqual([key, 'carrierId']);
		}
	});

	it('leaves order.updateCarrierStatus to the staff roles: OrdersService checks the carrier of the order', () => {
		const access = SOCKET_ACCESS['order.updateCarrierStatus'];

		expect(isAllowed(access, carrierA, ['o1', 5])).toBe(true);
		expect(isAllowed(access, store, ['o1', 5])).toBe(true);
		expect(isAllowed(access, { tenantId: t }, ['o1', 5])).toBe(false);
	});
});

describe("carrier record writes: a carrier's own record only (T-2996)", () => {
	const t = '0000000000000000000000aa';
	const carrierA = {
		tenantId: t,
		actor: { id: 'carrierA', role: 'carrier' as const },
	};
	const staff = {
		tenantId: t,
		actor: {
			id: 'a',
			role: 'admin' as const,
			tenantRole: 'staff' as const,
		},
	};
	const store = {
		tenantId: t,
		actor: { id: 'carrierA', role: 'warehouse' as const },
	};

	/**
	 * admins only: activity and the whole record (isActive, status,
	 * numberOfDeliveries, isSharedCarrier) are set by admins, not by the
	 * carrier itself (T-3003)
	 */
	const adminWrites = ['carrier.updateActivity', 'carrier.updateById'];
	/** the carrier app on its own record: status, email and location */
	const ownWrites = [
		'carrier.updateEmail',
		'carrier.updateGeoLocation',
		'carrier.updateStatus',
	];
	/** carrier listeners that change the carrier they name */
	const writes = [...adminWrites, ...ownWrites];

	it('covers every carrier listener but the reads, the login and the registration', () => {
		expect(
			Object.keys(SOCKET_ACCESS)
				.filter(
					(key) =>
						key.startsWith('carrier.') &&
						![
							'carrier.get',
							'carrier.getAllActive',
							'carrier.login',
							'carrier.register',
						].includes(key),
				)
				.sort(),
		).toEqual(writes);
	});

	it("lets a carrier login change its own record, never another carrier's", () => {
		for (const key of ownWrites) {
			const access = SOCKET_ACCESS[key];

			expect([
				key,
				isAllowed(access, carrierA, ['carrierA', { firstName: 'x' }]),
			]).toEqual([key, true]);
			expect([
				key,
				isAllowed(access, carrierA, ['carrierB', { firstName: 'x' }]),
			]).toEqual([key, false]);
			// no carrier id, or one that is not a plain id
			expect([key, isAllowed(access, carrierA)]).toEqual([key, false]);
			expect([
				key,
				isAllowed(access, carrierA, [['carrierA'], { firstName: 'x' }]),
			]).toEqual([key, false]);
		}
	});

	it('keeps updateActivity and updateById to admins: a carrier login cannot reactivate or edit even its own record (T-3003)', () => {
		for (const key of adminWrites) {
			const access = SOCKET_ACCESS[key];

			expect([
				key,
				isAllowed(access, carrierA, ['carrierA', true]),
			]).toEqual([key, false]);
			expect([
				key,
				isAllowed(access, carrierA, ['carrierA', { isActive: true }]),
			]).toEqual([key, false]);
			expect([
				key,
				isAllowed(access, carrierA, ['carrierB', { isActive: true }]),
			]).toEqual([key, false]);
			expect([key, access]).toEqual([key, { roles: ['admin'] }]);
		}
	});

	it('lets admins (any tenant role) change every carrier of their tenant, and no store or anonymous socket', () => {
		for (const key of writes) {
			expect([
				key,
				isAllowed(SOCKET_ACCESS[key], staff, ['carrierB', 2]),
			]).toEqual([key, true]);
			// stores edit their carriers with the GraphQL updateCarrier
			expect([
				key,
				isAllowed(SOCKET_ACCESS[key], store, ['carrierA', 2]),
			]).toEqual([key, false]);
			expect([
				key,
				isAllowed(SOCKET_ACCESS[key], { tenantId: t }, ['carrierA', 2]),
			]).toEqual([key, false]);
		}
	});

	it('reads the carrier id from the first argument of each listener a carrier login may call', () => {
		const source = fs.readFileSync(
			path.join(
				__dirname,
				'..',
				'..',
				'..',
				'services',
				'carriers',
				'CarriersService.ts',
			),
			'utf8',
		);

		for (const key of ownWrites) {
			const method = key.split('.')[1];
			const firstParam = new RegExp(
				`@asyncListener\\(\\)\\s*async\\s+${method}\\s*\\(\\s*(\\w+)\\s*:\\s*(?:Carrier\\['id'\\]|string)\\s*,`,
			).exec(source)?.[1];

			expect([key, firstParam]).toEqual([key, 'carrierId']);
		}
	});
});

describe("customer records: the customer's own record only (T-3084)", () => {
	const t = '0000000000000000000000aa';
	const customerA = {
		tenantId: t,
		actor: { id: 'customerA', role: 'user' as const },
	};
	const staff = {
		tenantId: t,
		actor: {
			id: 'a',
			role: 'admin' as const,
			tenantRole: 'staff' as const,
		},
	};
	const store = {
		tenantId: t,
		actor: { id: 'storeA', role: 'warehouse' as const },
	};
	const carrier = {
		tenantId: t,
		actor: { id: 'carrierA', role: 'carrier' as const },
	};
	const anonymous = { tenantId: t };

	/** the customer's own data: the customer and admins only */
	const ownOnly = [
		'user.get',
		'user.getCards',
		'user.addPaymentMethod',
		'user.updateEmail',
		'user.updateGeoLocation',
		'user-auth.addRegistrationInfo',
	];
	/** the merchant app edits a customer and lists its orders */
	const withStores = ['user.updateUser', 'user-orders.get'];
	const customerOps = [...ownOnly, ...withStores];

	it('limits a customer login to the customer id in the first argument', () => {
		for (const key of customerOps) {
			const access = SOCKET_ACCESS[key];

			expect([key, isAllowed(access, customerA, ['customerA', 'x'])]).toEqual(
				[key, true],
			);
			expect([key, isAllowed(access, customerA, ['customerB', 'x'])]).toEqual(
				[key, false],
			);
			// no customer id, or one that is not a plain id
			expect([key, isAllowed(access, customerA)]).toEqual([key, false]);
			expect([
				key,
				isAllowed(access, customerA, [['customerA'], 'x']),
			]).toEqual([key, false]);
		}
	});

	it('lets admins (any tenant role) work on every customer of their tenant', () => {
		for (const key of customerOps) {
			expect([
				key,
				isAllowed(SOCKET_ACCESS[key], staff, ['customerB', 'x']),
			]).toEqual([key, true]);
		}
	});

	it('refuses an anonymous socket and a carrier login on every customer operation', () => {
		for (const key of customerOps) {
			for (const ctx of [anonymous, carrier]) {
				expect([
					key,
					isAllowed(SOCKET_ACCESS[key], ctx, ['customerA', 'x']),
				]).toEqual([key, false]);
			}
		}
	});

	it("keeps a customer's cards, email, address and registration info from store logins", () => {
		for (const key of ownOnly) {
			expect([
				key,
				isAllowed(SOCKET_ACCESS[key], store, ['customerA', 'x']),
			]).toEqual([key, false]);
		}

		for (const key of withStores) {
			expect([
				key,
				isAllowed(SOCKET_ACCESS[key], store, ['customerA', 'x']),
			]).toEqual([key, true]);
		}
	});

	it('keeps registration, login, the existence checks and the static pages open', () => {
		for (const key of [
			'user-auth.register',
			'user-auth.registerWithToken',
			'user-auth.login',
			'user-auth.getRegistrationsSettings',
			// needs the current password; UsersAuthService checks a customer login
			'user-auth.updatePassword',
			'user-products.getPlaceholder',
			'user.getAboutUs',
			'user.getTermsOfUse',
			'user.getPrivacy',
			'user.getHelp',
		]) {
			expect([key, isAllowed(SOCKET_ACCESS[key], anonymous)]).toEqual([
				key,
				true,
			]);
		}
	});

	it('reads the customer id from the first argument of each listener', () => {
		const services = path.join(__dirname, '..', '..', '..', 'services', 'users');
		const files: Record<string, string> = {
			user: 'UsersService.ts',
			'user-orders': 'UsersOrdersService.ts',
			'user-auth': 'UsersAuthService.ts',
		};

		for (const key of customerOps) {
			const [router, method] = key.split('.');
			const source = fs.readFileSync(
				path.join(services, files[router]),
				'utf8',
			);
			const firstParam = new RegExp(
				`@(?:asyncListener|observableListener)\\(\\)\\s*(?:async\\s+)?${method}\\s*\\(\\s*(\\w+)\\s*:`,
			).exec(source)?.[1];

			expect([key, ['id', 'userId', 'customerId'].includes(firstParam!)]).toEqual(
				[key, true],
			);
		}
	});
});

describe('invite.create', () => {
	const tenantCtx = { tenantId: '0000000000000000000000aa' };
	const adminCtx = {
		...tenantCtx,
		actor: {
			id: 'a',
			role: 'admin' as const,
			tenantRole: 'admin' as const,
		},
	};

	function accessWithInvites(enabled: boolean) {
		let access: any;

		jest.isolateModules(() => {
			jest.doMock('../../../env', () => ({
				env: { SETTING_INVITES_ENABLED: enabled },
			}));
			access = require('./socket-access').SOCKET_ACCESS['invite.create'];
		});

		return access;
	}

	it('is open to a new customer of an open shop (invites off)', () => {
		expect(isAllowed(accessWithInvites(false), tenantCtx)).toBe(true);
	});

	it('is for admins only in an invite-only shop', () => {
		const access = accessWithInvites(true);

		expect(isAllowed(access, tenantCtx)).toBe(false);
		expect(isAllowed(access, adminCtx)).toBe(true);
	});
});
