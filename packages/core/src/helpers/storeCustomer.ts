import mongoose from 'mongoose';
import Order from '@modules/server.common/entities/Order';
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
