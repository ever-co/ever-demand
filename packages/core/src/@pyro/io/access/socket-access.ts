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
 * it. Customer flows of the shops stay public for now (DESIGN.md §5,
 * follow-up: customer ownership checks). The shops now get a customer login
 * token at registration (`user-auth.registerWithToken`) and send it in their
 * handshake, which the ownership checks need; they are not enforced yet, so a
 * shop session from before this change (a stored customer id, no token) keeps
 * working.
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

	// orders: customers follow, pay, confirm, comment and cancel their orders
	'order.get': 'public',
	'order.getStripeCurrency': 'public',
	'order.payWithStripe': 'public',
	'order.refundWithStripe': 'public',
	'order.confirm': 'public',
	'order.removeProducts': 'public',
	'order.addProductComment': 'public',
	'order.cancel': 'public',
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
	'user-auth.updatePassword': 'public',
	'user-auth.addRegistrationInfo': 'public',
	'user-auth.login': 'public',
	'user-auth.getRegistrationsSettings': 'public',
	'user-orders.get': 'public',
	'user-products.getPlaceholder': 'public',
	'user.updateUser': 'public',
	'user.get': 'public',
	'user.getCards': 'public',
	'user.addPaymentMethod': 'public',
	'user.updateEmail': 'public',
	'user.updateGeoLocation': 'public',
	'user.getAboutUs': 'public',
	'user.getTermsOfUse': 'public',
	'user.getPrivacy': 'public',
	'user.getHelp': 'public',

	// stores
	'warehouse-carriers.get': store,
	'warehouse-carriers.updatePassword': store,
	'warehouse-orders.get': store,
	'warehouse-orders.create': 'public',
	'warehouse-orders.userComplete': 'public',
	'warehouse-orders.addMore': 'public',
	'warehouse-orders.createByProductType': 'public',
	'warehouse-orders.cancel': 'public',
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
	'warehouse-users.get': store,
	'warehouse-users.getPromise': store,
};

export function socketAccessKey(
	routerName: string,
	listenerName: string,
): string {
	return `${routerName}.${listenerName}`;
}
