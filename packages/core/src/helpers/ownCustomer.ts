import { TenantContext } from '../tenant/tenant-context';

/**
 * A customer login (role `user`) works on its own customer record and orders
 * only. The access tables (GRAPHQL_ACCESS, SOCKET_ACCESS) check the customer
 * id when it is an argument of its own; these checks are for the calls where
 * it is inside another argument (an order, an order input) or where the call
 * stays open without a login (the password change). Admins, store and carrier
 * logins, and the server's own calls (no login) keep their access.
 */

/** Refuses a customer login on the record of another customer. */
export function assertOwnCustomer(customerId: unknown): void {
	const actor = TenantContext.actor();

	// a plain id only: an array or object could print as the actor's id
	if (
		actor?.role === 'user' &&
		(typeof customerId !== 'string' || customerId !== actor.id)
	) {
		throw new Error('Not allowed: this is not your customer record');
	}
}

/** Refuses a customer login on an order of another customer. */
export function assertOwnCustomerOrder(
	order: { user?: { id?: unknown; _id?: unknown } | null } | null | undefined,
): void {
	const actor = TenantContext.actor();

	if (actor?.role !== 'user') {
		return;
	}

	const owner = order?.user?.id ?? order?.user?._id;

	if (owner == null || String(owner) !== actor.id) {
		throw new Error('Not allowed: this is not your order');
	}
}
