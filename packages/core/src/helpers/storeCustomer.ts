import mongoose from 'mongoose';
import Order from '@modules/server.common/entities/Order';
import User from '@modules/server.common/entities/User';
import { getModel } from '@pyro/db-server/model';
import { TenantContext } from '../tenant/tenant-context';
import { isObjectIdHexString } from './objectIds';

/**
 * Store logins (role `warehouse`, the merchant app) on customer records: the
 * customers of their own store only, i.e. those with an order at the store.
 * The access tables let store logins call `user.updateUser` and
 * `user-orders.get` (SOCKET_ACCESS), but the customer id there is any
 * customer of the tenant; these checks tie it to the calling store (T-3084).
 * Admins, customers (the access tables check their own id) and the server's
 * own calls (no login) are not limited here.
 */

/** The store of a store login, else undefined. */
export function storeOfLogin(): string | undefined {
	const actor = TenantContext.actor();

	return actor?.role === 'warehouse' ? actor.id : undefined;
}

/**
 * Refuses a store login on a store that is not its own, with the answer for a
 * store that is not there (`WarehousesService.throwIfNotExists`), so a store
 * cannot tell another store of the tenant from a missing one. Admins and the
 * server's own calls (no store login) pass, and so do customer and carrier
 * logins: the access tables keep them off the store-scoped lists (a carrier
 * reaches store orders only through the orders offered to it). T-3096.
 */
export function assertOwnStore(storeId: unknown): void {
	const own = storeOfLogin();

	if (own !== undefined && storeId !== own) {
		throw Error(`Store with id '${String(storeId)}' does not exists!`);
	}
}

/** Whether the customer has an order (not deleted) at the store. */
async function hasOrderAtStore(
	customerId: string,
	storeId: string,
): Promise<boolean> {
	// the tenant plugin limits the query to the tenant of the call
	const found = await (getModel(Order) as any)
		.exists({
			'user._id': new mongoose.Types.ObjectId(customerId),
			warehouse: storeId,
			isDeleted: { $eq: false },
		})
		.exec();

	return found != null;
}

/**
 * The ids of the customers with an order (not deleted) at the store: the
 * customers of that store (T-3089).
 */
export async function storeCustomerIds(
	storeId: string,
): Promise<mongoose.Types.ObjectId[]> {
	// the tenant plugin limits the query to the tenant of the call
	return (getModel(Order) as any)
		.distinct('user._id', {
			warehouse: storeId,
			isDeleted: { $eq: false },
		})
		.exec();
}

/**
 * How long after its registration a customer without any order may still get
 * its first order from a store: the merchant app registers a walk-in customer
 * and orders for them straight away.
 */
export const WALK_IN_WINDOW_MS = 60 * 60 * 1000;

/** Whether the customer registered within WALK_IN_WINDOW_MS and has no order yet. */
async function isNewCustomerWithoutOrders(
	customerId: string,
): Promise<boolean> {
	const id = new mongoose.Types.ObjectId(customerId);

	const recent = await (getModel(User) as any)
		.exists({
			_id: id,
			isDeleted: { $eq: false },
			_createdAt: { $gte: new Date(Date.now() - WALK_IN_WINDOW_MS) },
		})
		.exec();

	if (recent == null) {
		return false;
	}

	const anyOrder = await (getModel(Order) as any)
		.exists({ 'user._id': id, isDeleted: { $eq: false } })
		.exec();

	return anyOrder == null;
}

/**
 * Refuses a store login on ordering for a customer that is not one of its
 * customers (an order at the store) or a new customer without any order yet
 * (the same answer for an unknown customer). Others pass.
 */
export async function assertStoreMayOrderFor(
	customerId: unknown,
	storeId: string,
): Promise<void> {
	if (
		!isObjectIdHexString(customerId) ||
		!(
			(await hasOrderAtStore(customerId, storeId)) ||
			(await isNewCustomerWithoutOrders(customerId))
		)
	) {
		throw new Error('Not allowed: this customer has no order at your store');
	}
}

/**
 * Refuses a store login on a customer without an order at its store (the
 * same answer for an unknown customer). Others pass.
 */
export async function assertStoreCustomer(customerId: unknown): Promise<void> {
	const storeId = storeOfLogin();

	if (storeId === undefined) {
		return;
	}

	if (
		!isObjectIdHexString(customerId) ||
		!(await hasOrderAtStore(customerId, storeId))
	) {
		throw new Error(
			'Not allowed: this customer has no order at your store',
		);
	}
}
