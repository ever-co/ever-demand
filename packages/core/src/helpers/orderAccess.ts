import { TenantContext } from '../tenant/tenant-context';
import { assertOwnCustomer } from './ownCustomer';

/**
 * Who may act on an order (T-3089, phase C of T-3080). The access tables
 * (SOCKET_ACCESS, GRAPHQL_ACCESS) only know the role of a login, and an order
 * is named by its id, which is guessable: these checks tie the login to THAT
 * order.
 *
 * - the customer of the order (the order's `user` is the login),
 * - the store of the order (its `warehouse` is the login),
 * - the carrier of the order (its `carrier` is the login), for the carrier's
 *   own actions only (reading it, moving its status),
 * - an admin of the tenant (every order of the tenant: the tenant plugin
 *   limits the queries to it).
 *
 * The server's own calls run without a login and keep their access; the
 * tables refuse anonymous sockets and requests before a service runs.
 */
export interface OrderParties {
	customer?: boolean;
	store?: boolean;
	carrier?: boolean;
}

/**
 * read an order: everybody who takes part in it. (A carrier that takes new
 * orders also reads an order offered for work, which has no carrier: that is
 * decided where the carrier is known, OrdersService._assertMayRead.)
 */
export const ORDER_READERS: OrderParties = {
	customer: true,
	store: true,
	carrier: true,
};
/** change an order (cancel, comment, edit lines, complete): its customer and its store */
export const ORDER_PARTIES: OrderParties = { customer: true, store: true };
/** pay and confirm an order: its customer */
export const ORDER_CUSTOMER_ONLY: OrderParties = { customer: true };

/**
 * One answer for an order that is not there and an order of somebody else, so
 * the call cannot tell whether an order id exists.
 */
export const ORDER_NOT_ALLOWED_MESSAGE = 'Not allowed: this is not your order';

type OrderLike = {
	user?: { id?: unknown; _id?: unknown } | null;
	warehouseId?: unknown;
	carrierId?: unknown;
};

function sameId(value: unknown, actorId: string): boolean {
	// a plain id only: an array or object could print as the actor's id
	return (
		value != null &&
		(typeof value === 'string' || typeof value === 'object') &&
		!Array.isArray(value) &&
		String(value) === actorId
	);
}

/**
 * Throws unless the login may act on `order` as one of `parties`. Admins, and
 * calls without a login (the server's own), pass for any order, also a missing
 * one (the caller then reports it is not there). Any other login is refused
 * on a missing order with the same error as on the order of somebody else.
 */
export function assertOrderAccess(
	order: OrderLike | null | undefined,
	parties: OrderParties,
): void {
	const actor = TenantContext.actor();

	if (actor == null || actor.role === 'admin') {
		return;
	}

	if (order != null) {
		if (actor.role === 'user' && parties.customer) {
			if (sameId(order.user?.id ?? order.user?._id, actor.id)) {
				return;
			}
		} else if (actor.role === 'warehouse' && parties.store) {
			if (sameId(order.warehouseId, actor.id)) {
				return;
			}
		} else if (actor.role === 'carrier' && parties.carrier) {
			if (sameId(order.carrierId, actor.id)) {
				return;
			}
		}
	}

	throw new Error(ORDER_NOT_ALLOWED_MESSAGE);
}

/**
 * Throws unless the login may create an order for the customer `userId` at the
 * store `warehouseId`:
 * - a customer login for itself (at any store),
 * - a store login at its own store only, for a customer of that store, or a
 *   customer just registered that has no order yet (the merchant app registers
 *   a walk-in customer and orders for them),
 * - never a carrier login,
 * - admins and the server's own calls for anyone.
 */
export async function assertMayCreateOrder(
	userId: unknown,
	warehouseId: unknown,
): Promise<void> {
	const actor = TenantContext.actor();

	if (actor == null || actor.role === 'admin') {
		return;
	}

	if (actor.role === 'user') {
		assertOwnCustomer(userId);
		return;
	}

	if (actor.role === 'warehouse') {
		if (typeof warehouseId !== 'string' || warehouseId !== actor.id) {
			throw new Error('Not allowed: this is not your store');
		}

		// read when needed: it loads the database layer
		const { assertStoreMayOrderFor } =
			require('./storeCustomer') as typeof import('./storeCustomer');

		await assertStoreMayOrderFor(userId, actor.id);
		return;
	}

	throw new Error('Not allowed: this login can not create orders');
}
