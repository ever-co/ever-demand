import type { TenantRole } from '@modules/server.common/interfaces/ITenant';
import type { ActorRole, TenantCtx } from '../../tenant/tenant-context';

/**
 * Who may call a GraphQL operation (a field of Query, Mutation or
 * Subscription). Every operation of the schema has an entry; an operation
 * without one is refused (graphql-access.spec.ts keeps the table complete).
 *
 * - `platform`: needs no tenant (tenant signup, logins by a username that is
 *   unique across tenants, tenant lookup).
 * - `public`: anyone, inside the tenant of the request (storefront reads,
 *   registration and login of the shop apps). A customer's own data is not
 *   public: it takes the customer's login token or an admin's (`ownRecord`).
 * - roles: a login token of the tenant with one of these roles; for admins,
 *   optionally only some tenant roles. A platform super-admin counts as an
 *   owner of whatever tenant they act in. Optionally, logins of some roles
 *   only on their own record (`ownRecord`).
 * - `superAdmin`: platform super-admins only.
 *
 * Which app uses what was read from the apps' GraphQL documents
 * (DESIGN.md §3.4); within a tenant, what each role may touch is unchanged.
 */
export type GraphQLAccess =
	| 'platform'
	| 'public'
	| 'superAdmin'
	/**
	 * Global data of the install (currencies): super-admins, and the owners and
	 * admins of the platform (default) tenant, i.e. of a single-tenant install.
	 */
	| 'platformAdmin'
	| {
			roles: ActorRole[];
			adminRoles?: TenantRole[];
			/**
			 * Logins of `roles` may call it for their own record only: the call's
			 * argument `arg` (a GraphQL argument name, or the position of a
			 * socket.io listener argument) must be their own id. A store login
			 * changes its own store's products; admins those of every store.
			 */
			ownRecord?: { roles: ActorRole[]; arg: string | number };
	  };

const admin = { roles: ['admin'] as ActorRole[] };
const manager = {
	roles: ['admin'] as ActorRole[],
	adminRoles: ['owner', 'admin'] as TenantRole[],
};
const owner = {
	roles: ['admin'] as ActorRole[],
	adminRoles: ['owner'] as TenantRole[],
};
const store = { roles: ['admin', 'warehouse'] as ActorRole[] };
/** a store login on its own store only (the `warehouseId` argument); admins on every store */
const ownStore = {
	...store,
	ownRecord: { roles: ['warehouse'] as ActorRole[], arg: 'warehouseId' },
};
/** a store login on its own store record only (the `id` argument); admins on every store */
const ownStoreRecord = {
	...store,
	ownRecord: { roles: ['warehouse'] as ActorRole[], arg: 'id' },
};
/** a store login on its own store only (the `storeId` argument); admins on every store */
const ownStoreById = {
	...store,
	ownRecord: { roles: ['warehouse'] as ActorRole[], arg: 'storeId' },
};
/** creates or removes logins (members) and customers: not staff */
const storeManager = {
	roles: ['admin', 'warehouse'] as ActorRole[],
	adminRoles: ['owner', 'admin'] as TenantRole[],
};
const carrier = { roles: ['admin', 'carrier'] as ActorRole[] };
const staffApps = { roles: ['admin', 'warehouse', 'carrier'] as ActorRole[] };
/** a carrier login on its own record only (the `id` argument) */
const ownCarrierRecord = {
	roles: ['carrier'] as ActorRole[],
	arg: 'id',
};
/** admins on every carrier; a carrier login on its own record only */
const ownCarrier = { ...carrier, ownRecord: ownCarrierRecord };
/**
 * admins on every carrier; a store login (the merchant app edits its
 * carriers) on its own carriers only, which CarrierResolver checks with
 * WarehousesCarriersService.getOwnCarrier (the guard cannot see a store's
 * carriers); a carrier login on its own record only
 */
const staffAppsOwnCarrier = { ...staffApps, ownRecord: ownCarrierRecord };
/**
 * admins on every customer; a customer login (a shop's, from its registration
 * or login) on its own record only, by the argument that holds its id
 */
const ownCustomerBy = (arg: string) => ({
	roles: ['admin', 'user'] as ActorRole[],
	ownRecord: { roles: ['user'] as ActorRole[], arg },
});
/** the customer id is the `id` argument */
const ownCustomer = ownCustomerBy('id');
/** the customer id is the `userId` argument */
const ownCustomerByUserId = ownCustomerBy('userId');
/** the customer id is the `customerId` argument */
const ownCustomerByCustomerId = ownCustomerBy('customerId');
/**
 * reads an order by its id: the resolver and OrdersService.get refuse a login
 * that is not the customer, the store or the assigned carrier of THAT order
 * (helpers/orderAccess.ts, T-3089); admins read every order of the tenant
 */
const customerOrder = {
	roles: ['admin', 'warehouse', 'carrier', 'user'] as ActorRole[],
};
/**
 * creates an order for the customer in `createInput.userId` at the store in
 * `createInput.warehouseId`, which the guard cannot read: the service refuses
 * a customer login on another customer, and a store login on another store or
 * on a customer that is not its own (assertMayCreateOrder in
 * WarehousesOrdersService.create, T-3089)
 */
const orderForCustomer = {
	roles: ['admin', 'warehouse', 'user'] as ActorRole[],
};
/**
 * pays an order: the customer of the order and admins (OrdersService.payWithStripe
 * ties the login to the order)
 */
const customerOrAdmin = { roles: ['admin', 'user'] as ActorRole[] };

export const GRAPHQL_ACCESS: Readonly<Record<string, GraphQLAccess>> = {
	// tenants, signup and billing (tenant.types.graphql)
	signupTenant: 'platform',
	isTenantSlugAvailable: 'platform',
	tenantPlans: 'platform',
	tenantBySlug: 'platform',
	currentTenant: 'public',
	updateTenant: manager,
	tenantUsage: admin,
	tenantMembers: admin,
	setAdminRole: manager,
	removeAdmin: manager,
	createBillingCheckout: owner,
	createBillingPortal: owner,
	tenants: 'superAdmin',
	setTenantStatus: 'superAdmin',

	// admins
	admin: store,
	adminAuthenticated: 'platform',
	adminByEmail: admin,
	adminLogin: 'platform',
	registerAdmin: manager,
	updateAdmin: admin,
	updateAdminPassword: admin,
	adminAppSettings: admin,

	// carriers
	carrierLogin: 'platform',
	getActiveCarriers: store,
	getCarrier: staffApps,
	getCarrierByUsername: store,
	getCarriers: store,
	getCountOfCarriers: store,
	registerCarrier: storeManager,
	// a store login removes its own carriers only, which CarrierResolver
	// checks with WarehousesCarriersService.getOwnCarrier (the guard cannot
	// see a store's carriers); admins (owner, admin) every carrier (T-3012)
	removeCarrier: storeManager,
	removeCarriersByIds: storeManager,
	// admins and stores (the merchant app), not carrier logins: it writes
	// isActive, status, numberOfDeliveries and isSharedCarrier, which admins
	// set, so a carrier could undo its own block or deactivation (T-3003)
	updateCarrier: store,
	updateCarrierEmail: ownCarrier,
	updateCarrierPassword: ownCarrier,
	updateCarrierStatus: staffAppsOwnCarrier,
	getCarrierCurrentOrder: staffApps,
	getCarrierOrders: staffApps,
	getCarrierOrdersHistory: staffApps,
	getCountOfCarrierOrdersHistory: staffApps,

	// currencies are shared by all tenants
	currencies: 'public',
	createCurrency: 'platformAdmin',

	// demo data (also behind FAKE_DATA_GENERATOR)
	clearAll: manager,
	generate1000Customers: admin,
	generate1000InviteRequests: admin,
	generate1000InvitesConnectedToInviteRequests: admin,
	generateActiveAndAvailableOrdersPerCarrier: admin,
	generatePastOrdersPerCarrier: admin,
	generateRandomOrdersCurrentStore: admin,
	// demo orders for a customer: the customer itself (the shops' invite-by-code) or an admin
	generateOrdersByCustomerId: ownCustomerByCustomerId,
	addOrdersToTake: admin,
	addTakenOrders: admin,

	// devices (shop apps register theirs)
	// a device holds its push channel (channelId): only admins read or change one
	// (the shops create theirs and change its language over socket.io)
	device: admin,
	devices: admin,
	createDevice: 'public',
	updateDevice: admin,
	updateDeviceLanguage: 'public',
	removeDevice: admin,
	removeDeviceByIds: admin,
	deviceCreated: admin,

	// storefront: products and stores near the customer
	geoLocationProducts: 'public',
	geoLocationProductsByPaging: 'public',
	getCountOfGeoLocationProducts: 'public',
	getCloseMerchants: 'public',
	getOrderForWork: carrier,
	getOrdersForWork: carrier,
	getCountOfOrdersForWork: carrier,

	// invites (invite-only shops)
	invite: 'public',
	getInviteByCode: 'public',
	getInviteByLocation: 'public',
	invites: admin,
	getCountOfInvites: admin,
	createInvite: admin,
	updateInvite: admin,
	removeInvite: admin,
	removeInvitesByIds: admin,
	createInviteRequest: 'public',
	inviteRequest: 'public',
	invitesRequests: admin,
	getCountOfInvitesRequests: admin,
	updateInviteRequest: admin,
	removeInviteRequest: admin,
	removeInvitesRequestsByIds: admin,

	// orders
	getOrder: customerOrder,
	createOrder: orderForCustomer,
	payOrderWithStripe: customerOrAdmin,
	// a store login passes its own store id only (`findInput.warehouse`,
	// `storeId`): assertOwnStore in the resolvers and services (T-3096)
	orders: store,
	getCompletedOrdersInfo: store,
	getOrderedUsersInfo: store,
	getUsersOrdersCountInfo: admin,
	getMerchantsOrdersCountInfo: admin,
	getOrdersChartTotalOrders: admin,
	getDashboardCompletedOrders: admin,
	getDashboardCompletedOrdersToday: admin,
	// no carrier argument: OrdersService refuses a carrier login on another
	// carrier's order
	updateOrderCarrierStatus: carrier,
	// no store argument: OrdersService refuses a store login on another
	// store's order
	updateOrderWarehouseStatus: store,

	// products and categories
	product: 'public',
	products: 'public',
	getCountOfProducts: store,
	createProduct: store,
	saveProduct: store,
	removeProductsByIds: admin,
	productsCategories: 'public',
	productsCategory: 'public',
	createProductsCategory: admin,
	updateProductsCategory: admin,
	removeProductsCategoriesByIds: admin,
	promotions: 'public',
	createPromotion: store,
	updatePromotion: store,
	removePromotion: store,
	removePromotionsByIds: store,

	// customers
	// a customer's data: the customer (its login token, which the shops get at
	// registration) and admins; the customer id is ObjectId-guessable (DESIGN.md §5.3)
	user: ownCustomer,
	getOrders: ownCustomerByUserId,
	registerUser: 'public',
	// also returns the login token of the customer it just created
	registerUserWithToken: 'public',
	updateUser: ownCustomer,
	userLogin: 'public',
	// adds an email and a password to a customer that has none
	addUserRegistrationInfo: ownCustomer,
	updateUserEmail: ownCustomerByUserId,
	// open without a login (it needs the current password), but
	// UsersAuthService refuses a customer login on another customer's password
	updateUserPassword: 'public',
	isUserExists: 'public',
	isUserEmailExists: 'public',
	getSocial: admin,
	// a store login lists its own store's customers only (UsersService.getUsers, T-3089)
	users: store,
	getCountOfUsers: admin,
	getCustomerMetrics: admin,
	banUser: manager,
	unbanUser: manager,
	removeUsersByIds: manager,

	// stores
	warehouse: 'public',
	warehouseLogin: 'platform',
	warehouses: store,
	getAllStores: store,
	getAllActiveStores: 'public',
	getMerchantsBuyName: 'public',
	getStoreProducts: 'public',
	getStoreAvailableProducts: 'public',
	// a store login passes its own store id only (assertOwnStore, T-3096)
	getStoreCustomers: store,
	countStoreCustomers: store,
	// customer counts of every store: the admin dashboard only
	getCountExistingCustomers: admin,
	getCountExistingCustomersToday: admin,
	getCountOfMerchants: store,
	hasExistingStores: store,
	nearbyStores: store,
	registerWarehouse: manager,
	removeWarehousesByIds: manager,
	updateStoreGeoLocation: store,
	// store A's login must not try passwords on store B (T-3043)
	updateWarehousePassword: ownStoreRecord,
	// a store login passes its own store id only (assertOwnStore, T-3096)
	getStoreCarriers: store,
	getNextOrderNumber: store,
	getStoreOrders: store,
	getStoreOrdersTableData: store,
	getCountOfStoreOrders: store,
	getMerchantsOrders: admin,
	getDashboardOrdersChartOrders: admin,
	getOrdersInDelivery: store,
	// soft-deletes a customer's orders at the store of `storeId`: a store login
	// on its own store only, admins on every store (T-3045)
	removeUserOrders: ownStoreById,

	// store products
	getWarehouseProduct: 'public',
	getProductsWithPagination: 'public',
	getProductsCount: 'public',
	addWarehouseProducts: ownStore,
	removeWarehouseProducts: ownStore,
	updateWarehouseProduct: ownStore,
};

/**
 * Whether `ctx` may run an operation with `access` (see GRAPHQL_ACCESS).
 * `args`: the arguments of the call (GraphQL: by name; socket.io: the
 * listener's arguments in order), read by an `ownRecord` rule. Without them,
 * such a rule refuses the logins it limits.
 */
export function isAllowed(
	access: GraphQLAccess | undefined,
	ctx: TenantCtx | undefined,
	args?: Readonly<Record<string, unknown>> | readonly unknown[],
): boolean {
	if (access === undefined) {
		return false;
	}

	if (access === 'platform') {
		return true;
	}

	if (ctx?.tenantId == null) {
		return false;
	}

	if (access === 'public') {
		return true;
	}

	const actor = ctx.actor;

	if (actor == null) {
		return false;
	}

	if (access === 'superAdmin') {
		return actor.role === 'admin' && actor.isSuperAdmin === true;
	}

	if (access === 'platformAdmin') {
		return isPlatformAdmin(actor, ctx.tenantId);
	}

	if (!access.roles.includes(actor.role)) {
		return false;
	}

	if (
		actor.role === 'admin' &&
		access.adminRoles &&
		!actor.isSuperAdmin &&
		!access.adminRoles.includes(actor.tenantRole ?? 'admin')
	) {
		return false;
	}

	const own = access.ownRecord;

	if (own?.roles.includes(actor.role)) {
		// a plain id only: an array or object could print as the actor's id
		const id = (args as Record<string | number, unknown> | undefined)?.[
			own.arg
		];
		return typeof id === 'string' && id === actor.id;
	}

	return true;
}

/** Access to a field resolver (`@ResolveField`) of an object type. */
export interface FieldAccess {
	access: GraphQLAccess;
	/**
	 * Logins of these roles may resolve the field on their own record only
	 * (a store its own orders, a carrier its own devices); admins on any.
	 */
	ownRecordRoles?: ActorRole[];
}

/**
 * Who may resolve each field resolver, `<Type>.<field>`. The operation that
 * returned the parent was checked by GRAPHQL_ACCESS, but these fields read
 * more records (a public store lookup must not list the store's orders,
 * customers or carriers). The guard checks them too (fieldResolverEnhancers);
 * a field resolver without an entry is refused, and graphql-access.spec.ts
 * keeps the table complete.
 */
export const GRAPHQL_FIELD_ACCESS: Readonly<Record<string, FieldAccess>> = {
	// shops follow their order: its store and carrier (public profiles)
	'Order.warehouse': { access: 'public' },
	'Order.carrier': { access: 'public' },
	// a store's orders, customers, carriers and devices: admins, or the store itself
	'Warehouse.orders': { access: store, ownRecordRoles: ['warehouse'] },
	'Warehouse.users': { access: store, ownRecordRoles: ['warehouse'] },
	'Warehouse.carriers': { access: store, ownRecordRoles: ['warehouse'] },
	'Warehouse.devices': { access: store, ownRecordRoles: ['warehouse'] },
	// devices hold push channels: admins, or the carrier itself
	'Carrier.devices': { access: carrier, ownRecordRoles: ['carrier'] },
	'User.devices': { access: admin },
	// the ids of those devices, likewise
	'Warehouse.devicesIds': { access: store, ownRecordRoles: ['warehouse'] },
	'Carrier.devicesIds': { access: carrier, ownRecordRoles: ['carrier'] },
	'User.devicesIds': {
		access: { roles: ['admin', 'user'] },
		ownRecordRoles: ['user'],
	},
};

/** Whether `ctx` may resolve the field `key` (`<Type>.<field>`) of `parent`. */
export function isFieldAllowed(
	key: string,
	ctx: TenantCtx | undefined,
	parent: { id?: unknown; _id?: unknown } | null | undefined,
): boolean {
	const rule = GRAPHQL_FIELD_ACCESS[key];

	if (!rule || !isAllowed(rule.access, ctx)) {
		return false;
	}

	const actor = ctx?.actor;

	if (actor && rule.ownRecordRoles?.includes(actor.role)) {
		const id = parent?.id ?? parent?._id;
		return id != null && String(id) === actor.id;
	}

	return true;
}

/** A super-admin, or an owner / admin of the platform (default) tenant. */
function isPlatformAdmin(
	actor: NonNullable<TenantCtx['actor']>,
	tenantId: string,
): boolean {
	if (actor.role !== 'admin') {
		return false;
	}

	if (actor.isSuperAdmin === true) {
		return true;
	}

	// read when needed: the directory loads the env and the database layer
	const { tenantDirectory } =
		require('../../tenant/tenant-directory') as typeof import('../../tenant/tenant-directory');

	return (
		tenantId === tenantDirectory.getDefaultTenantId() &&
		['owner', 'admin'].includes(actor.tenantRole ?? 'admin')
	);
}
