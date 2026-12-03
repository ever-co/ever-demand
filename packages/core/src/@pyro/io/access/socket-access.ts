import type { GraphQLAccess } from '../../../graphql/access/graphql-access';

/**
 * Who may call a socket.io (pyro RPC) listener, `<router>.<method>`. Same
 * levels as GRAPHQL_ACCESS: `platform` (no tenant needed), `public` (anyone,
 * inside the tenant of the socket), roles (the login token sent in the
 * handshake `auth.token`; `ownRecord` reads the listener argument at that
 * position), `superAdmin`. A listener without an entry is refused
 * (socket-access.spec.ts keeps the table complete).
 *
 * The roles come from the handshake: the merchant, carrier and admin apps
 * send their login token there (common-angular SOCKET_AUTH) and reconnect
 * after a login. Listeners that also take a `token` argument keep checking
 * it.
 *
 * Customers: the shops get a customer login token at registration
 * (`user-auth.registerWithToken`) and send it in their handshake. Ownership is
 * enforced: a customer's record (`user.*`, `user-orders.get`, adding
 * registration info) is for that customer (role `user`, `ownRecord` on the
 * customer id argument) and for admins, and a customer login can create
 * orders for itself only (WarehousesOrdersService.create). What stays public:
 * registration, login, the existence checks, browsing and the static pages. A
 * shop session without a token (a stored customer id only) is refused and the
 * shop registers again.
 *
 * Orders (T-3089): the order listeners take an order id, not a customer id, so
 * the table lets in the roles that take part in an order (customer, store,
 * carrier for reads) and admins, and no anonymous socket; the service then
 * ties the login to THAT order (helpers/orderAccess.ts): its customer, its
 * store, its assigned carrier (reads), an admin. Same answer for an order that
 * is not there.
 *
 * Store-scoped lists (T-3096): `warehouse-users.get` / `getPromise`,
 * `warehouse-orders.get`, `warehouse-carriers.get` and the store reads of
 * `order` (`getOrderedUsersInfo`, `getOrdersInDelivery`,
 * `getStoreOrdersChartTotalOrders`) take any store login in the table, and
 * the listener ties the store id to the login (`assertOwnStore`,
 * helpers/storeCustomer.ts): a store login gets its own store only, and the
 * answer for a store that is not there otherwise; admins any store.
 */
export type SocketAccess = GraphQLAccess;

const admin = { roles: ['admin'] as any };
const manager = {
	roles: ['admin'] as any,
	adminRoles: ['owner', 'admin'] as any,
};
const store = { roles: ['admin', 'warehouse'] as any };
/**
 * a store login on its own store only: the first argument (`warehouseId`)
 * must be its id; admins on every store of the tenant
 */
const ownStore = {
	roles: ['admin', 'warehouse'] as any,
	ownRecord: { roles: ['warehouse'] as any, arg: 0 },
};
/**
 * a store login on its own store's orders only: the third argument
 * (`warehouseId`) must be its id, and the listener ties the order to that
 * store (assertOrderStore); admins on every store of the tenant
 */
const ownStoreOrder = {
	roles: ['admin', 'warehouse'] as any,
	ownRecord: { roles: ['warehouse'] as any, arg: 2 },
};
/** creates logins (members): owners / admins of the tenant, and stores for their carriers */
const storeManager = {
	roles: ['admin', 'warehouse'] as any,
	adminRoles: ['owner', 'admin'] as any,
};
const carrier = { roles: ['admin', 'carrier'] as any };
/**
 * a carrier login on its own record and orders only: the first argument
 * (`carrierId`) must be its id; admins on every carrier of the tenant
 */
const ownCarrier = {
	roles: ['admin', 'carrier'] as any,
	ownRecord: { roles: ['carrier'] as any, arg: 0 },
};
const staffApps = { roles: ['admin', 'warehouse', 'carrier'] as any };
/**
 * a customer login on its own record only: the first argument (`userId`)
 * must be its id; admins on every customer of the tenant
 */
const ownCustomer = {
	roles: ['admin', 'user'] as any,
	ownRecord: { roles: ['user'] as any, arg: 0 },
};
/**
 * like ownCustomer, and store logins too: the merchant app lists the orders
 * of its customers and edits a customer. The customer id is any customer of
 * the tenant here; the listeners tie it to the store of the login
 * (helpers/storeCustomer.ts): `user.updateUser` refuses a customer without an
 * order at that store, `user-orders.get` lists that store's orders only.
 */
const ownCustomerOrStore = {
	roles: ['admin', 'warehouse', 'user'] as any,
	ownRecord: { roles: ['user'] as any, arg: 0 },
};

/**
 * the logins that take part in an order: its customer, its store, and its
 * assigned carrier (reads only); admins any. Which order is checked by the
 * service (helpers/orderAccess.ts)
 */
const orderReaders = {
	roles: ['admin', 'user', 'warehouse', 'carrier'] as any,
};
/** the customer or the store of an order, and admins (cancel, comment, edit lines, order) */
const orderParties = { roles: ['admin', 'user', 'warehouse'] as any };
/** the customer of an order, and admins (pay, confirm) */
const customerOrAdmin = { roles: ['admin', 'user'] as any };

export const SOCKET_ACCESS: Readonly<Record<string, SocketAccess>> = {
	// carrier-orders (carrier app)
	'carrier-orders.selectedForDelivery': ownCarrier,
	'carrier-orders.getCount': staffApps,
	'carrier-orders.skipOrders': ownCarrier,
	'carrier-orders.updateStatus': ownCarrier,
	'carrier-orders.cancelDelivery': ownCarrier,
	'carrier-orders.getAvailable': staffApps,
	'carrier-orders.get': staffApps,
	'carrier-orders.getCarrierOrders': staffApps,
	'carrier-orders.getCarrierCurrentOrder': staffApps,
	'carrier-orders.getCountOfCarrierOrdersHistory': staffApps,
	'carrier-orders.getCarrierOrdersHistory': staffApps,

	// carriers
	'carrier.get': 'public', // shops track the carrier of an order
	'carrier.getAllActive': staffApps,
	'carrier.register': storeManager,
	'carrier.login': 'platform',
	// the carrier app sets its own status (Online or Offline only, never
	// while Blocked: CarriersService.updateStatus) and location; stores edit
	// their carriers with the GraphQL updateCarrier (the merchant app)
	'carrier.updateStatus': ownCarrier,
	'carrier.updateEmail': ownCarrier,
	'carrier.updateGeoLocation': ownCarrier,
	// admins only (the admin app): activity, status, numberOfDeliveries and
	// isSharedCarrier are set by admins, not by the carrier itself, so a
	// carrier cannot undo its deactivation or block (T-3003)
	'carrier.updateActivity': admin,
	'carrier.updateById': admin,

	// devices of the shops
	'device.get': 'public',
	'device.create': 'public',
	'device.updateLanguage': 'public',

	// geo
	'geo-location-orders.get': carrier,
	'geo-location-orders.getCountOfOrdersForWork': carrier,
	'geo-location-orders.getOrdersForWork': carrier,
	'geo-location-products.get': 'public',
	'geo-location-products.getCountOfGeoLocationProducts': 'public',
	'geo-location-products.geoLocationProductsByPaging': 'public',
	'geo-location.getAddressByCoordinatesUsingArcGIS': 'public',
	'geo-location-warehouses.get': 'public',
	'geo-location-warehouses.getMerchants': 'public',

	// invites (invite-only shops)
	'invite-request.get': 'public',
	'invite-request.create': 'public',
	'invite-request.getInvitesRequests': admin,
	'invite.get': 'public',
	'invite.getInvitedStreetLocations': 'public',
	// Open shops (invites off): a new customer's shop creates the invite for their
	// address, then registers (shop-web byLocation, Ionic by-location, Expo
	// InviteByLocationScreen). Invite-only shops: only admins invite. Read when
	// called, so loading this table does not load the env.
	get 'invite.create'(): SocketAccess {
		const { env } =
			require('../../../env') as typeof import('../../../env');

		return env.SETTING_INVITES_ENABLED ? admin : 'public';
	},
	'invite.getInvitesSettings': 'public',
	'invite.getByCode': 'public',
	'invite.getByLocation': 'public',
	'invite.getInvites': admin,

	// orders: customers follow, pay, confirm, comment and cancel their orders.
	// The role is checked here; whose order it is, by OrdersService and
	// WarehousesOrdersService (helpers/orderAccess.ts, T-3089)
	'order.get': orderReaders,
	'order.getStripeCurrency': 'public',
	'order.payWithStripe': customerOrAdmin,
	'order.refundWithStripe': orderParties,
	'order.confirm': customerOrAdmin,
	'order.removeProducts': orderParties,
	'order.addProductComment': orderParties,
	'order.cancel': orderParties,
	// no store or carrier argument: OrdersService refuses a store login on
	// another store's order and a carrier login on another carrier's order
	// (DeliveryCompleted also marks the order paid)
	'order.updateCarrierStatus': staffApps,
	// no store argument: OrdersService refuses a store login on another
	// store's order
	'order.updateWarehouseStatus': store,
	'order.addProducts': ownStoreOrder,
	'order.decreaseOrderProducts': ownStoreOrder,
	'order.paid': store,
	// the store reads below: the login's own store only (OrdersService, T-3096)
	'order.getStoreOrdersChartTotalOrders': store,
	'order.getOrdersChartTotalOrders': admin,
	'order.getDashboardCompletedOrdersToday': admin,
	'order.getOrderedUsersInfo': store,
	'order.getDashboardCompletedOrders': admin,
	'order.getOrdersInDelivery': store,

	// catalog
	'products-category.get': 'public',
	'products-category.create': admin,
	'products-category.update': admin,
	'products-category.remove': admin,
	'product.get': 'public',
	'product.getProducts': 'public',
	'product.create': store,
	'product.update': store,
	'product.save': store,

	// customers (shops)
	'user-auth.register': 'public',
	// also returns the login token of the customer it just created
	'user-auth.registerWithToken': 'public',
	// open without a login (it needs the current password), but UsersAuthService
	// refuses a customer login on another customer's password (assertOwnCustomer)
	'user-auth.updatePassword': 'public',
	// adds an email and a password to a customer that has none: it takes the
	// login of that customer (the shops get it at registration) or an admin's
	'user-auth.addRegistrationInfo': ownCustomer,
	'user-auth.login': 'public',
	'user-auth.getRegistrationsSettings': 'public',
	'user-orders.get': ownCustomerOrStore,
	'user-products.getPlaceholder': 'public',
	// the merchant app edits its customers
	'user.updateUser': ownCustomerOrStore,
	'user.get': ownCustomer,
	'user.getCards': ownCustomer,
	'user.addPaymentMethod': ownCustomer,
	'user.updateEmail': ownCustomer,
	'user.updateGeoLocation': ownCustomer,
	'user.getAboutUs': 'public',
	'user.getTermsOfUse': 'public',
	'user.getPrivacy': 'public',
	'user.getHelp': 'public',

	// stores
	// the login's own store only (WarehousesCarriersService, T-3096)
	'warehouse-carriers.get': store,
	'warehouse-carriers.updatePassword': store,
	// the login's own store only (WarehousesOrdersService, T-3096)
	'warehouse-orders.get': store,
	// the customer orders for itself, a store at its own store for its
	// customers (assertMayCreateOrder); the others by the order's customer or store
	'warehouse-orders.create': orderParties,
	'warehouse-orders.userComplete': orderParties,
	'warehouse-orders.addMore': orderParties,
	'warehouse-orders.createByProductType': orderParties,
	'warehouse-orders.cancel': orderParties,
	'warehouse-products.get': 'public',
	'warehouse-products.getProductsWithPagination': 'public',
	'warehouse-products.getProductsCount': 'public',
	'warehouse-products.getAvailable': 'public',
	'warehouse-products.getTopProducts': 'public',
	'warehouse-products.getProduct': 'public',
	'warehouse-products.remove': ownStore,
	'warehouse-products.add': ownStore,
	'warehouse-products.increaseCount': ownStore,
	'warehouse-products.increaseSoldCount': ownStore,
	'warehouse-products.saveUpdated': ownStore,
	'warehouse-products.changePrice': ownStore,
	'warehouse-products.decreaseCount': ownStore,
	'warehouse-products.decreaseSoldCount': ownStore,
	'warehouse-products.changeProductAvailability': ownStore,
	'warehouse-products.changeProductTakeaway': ownStore,
	'warehouse-products.changeProductDelivery': ownStore,
	'warehouse.getAllActive': 'public',
	'warehouse.getAllStores': store,
	'warehouse.register': manager,
	// first argument: the store id; store A's login must not try passwords on store B (T-3043)
	'warehouse.updatePassword': ownStore,
	'warehouse.login': 'platform',
	'warehouse.get': 'public',
	'warehouse.updateGeoLocation': store,
	'warehouse.updateAvailability': store,
	'warehouse.save': store,
	// the store id is the login's own store (WarehousesUsersService, T-3096)
	'warehouse-users.get': store,
	'warehouse-users.getPromise': store,
};

export function socketAccessKey(
	routerName: string,
	listenerName: string,
): string {
	return `${routerName}.${listenerName}`;
}
